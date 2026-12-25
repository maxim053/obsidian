"""Миграции только нового физического кластера П3 с разделением ролей."""
import json
import os
from pathlib import Path
import psycopg
from psycopg import sql

RUN = Path('/run/basework-p3')


def marker():
    instance = os.environ.get('BASEWORK_P3_INSTANCE')
    project = 'basework-p4-20261105' if os.environ.get('BASEWORK_PROFILE') == 'basework-p4' else 'basework-p3-20261103'
    if os.environ.get('BASEWORK_PROFILE') == 'basework-p5':
        project = 'basework-p5-20261106'
    value = {'project': project, 'instance': instance, 'synthetic_only': True}
    if instance not in {'fresh', 'upgrade'} or json.loads((RUN / 'manifest.json').read_text()) != value:
        raise RuntimeError('Неверный экземпляр П3')
    return value['project'] + '-' + instance


def verify(connection, role):
    with connection.cursor() as cursor:
        cursor.execute("SELECT current_database(),session_user,current_user,current_setting('cluster_name'),inet_server_port(),inet_server_addr()::text")
        actual = cursor.fetchone()
        if actual[:5] != ('mw_beta', role, role, marker(), 5432) or not actual[5]:
            raise RuntimeError('Адрес/порт/БД/роль/кластер не совпали')
        cursor.execute('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolreplication FROM pg_roles WHERE rolname=current_user')
        if role != 'mw_beta_bootstrap' and cursor.fetchone() != (False,) * 5:
            raise RuntimeError('Недопустимые права роли')
    return {'database': actual[0], 'session_user': actual[1], 'cluster': actual[3], 'port': actual[4], 'address': actual[5]}


def bootstrap():
    marker()
    with psycopg.connect(host='postgres', port=5432, dbname='mw_beta', user='mw_beta_bootstrap',
                         password=Path('/run/secrets/db_bootstrap_password').read_text().strip()) as conn:
        result = verify(conn, 'mw_beta_bootstrap')
        if conn.execute("SELECT count(*) FROM pg_tables WHERE schemaname='public'").fetchone() != (0,):
            raise RuntimeError('Хранилище уже содержит схему')
        if conn.execute("SELECT count(*) FROM pg_roles WHERE rolname IN ('mw_beta_web','mw_beta_migrator')").fetchone() != (0,):
            raise RuntimeError('Роли уже существуют')
        for database in ('mw_beta', 'postgres', 'template1'):
            conn.execute(sql.SQL('REVOKE CONNECT,TEMPORARY ON DATABASE {} FROM PUBLIC').format(sql.Identifier(database)))
        conn.execute('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
        for role, name in [('mw_beta_migrator', 'db_migrator_password'), ('mw_beta_web', 'db_web_password')]:
            conn.execute(sql.SQL('CREATE ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD {}').format(
                sql.Identifier(role), sql.Literal(Path('/run/secrets/' + name).read_text().strip())))
            conn.execute(sql.SQL('GRANT CONNECT ON DATABASE mw_beta TO {}').format(sql.Identifier(role)))
            conn.execute(sql.SQL('GRANT USAGE ON SCHEMA public TO {}').format(sql.Identifier(role)))
        conn.execute('ALTER SCHEMA public OWNER TO mw_beta_migrator')
        conn.execute('CREATE SCHEMA mw_isolation AUTHORIZATION mw_beta_migrator')
    (RUN / 'bootstrap-checked.json').write_text(json.dumps(result, indent=2))
    print('PASS: новый экземпляр и отдельные роли проверены')


def migrate():
    import django
    django.setup()
    from django.conf import settings
    from django.core.management import call_command
    from django.db import connection, transaction
    from tools import access_web_grants as acl
    before = verify(connection, 'mw_beta_migrator')
    with connection.cursor() as c:
        c.execute("SELECT to_regclass('public.django_migrations')")
        fresh = c.fetchone() == (None,)
    if fresh:
        from django.db.migrations.executor import MigrationExecutor
        executor = MigrationExecutor(connection)
        executor.migrate([node for node in executor.loader.graph.leaf_nodes() if node[0] != 'central'])
    if fresh:
        with transaction.atomic(), connection.cursor() as c:
            for table in (*acl.READ_TABLES, 'basework_identitybinding', 'basework_federatedsession', 'basework_applicationaccess'):
                c.execute('GRANT SELECT ON public.' + table + ' TO mw_beta_web')
            acl.apply_fresh(c, acl.MAIN_ROLE)
            from tools.isolation_web_contract import apply as isolation
            from tools.financial_web_contract import apply as finance
            from tools.basework_user_admin_contract import apply as admin
            isolation(c, Path('/run/secrets/isolation_signing_key').read_bytes())
            finance(c)
            admin(c)
    call_command('migrate', *(['central','0007_strict_protocol_types'] if os.environ.get('BASEWORK_P3_PHASE')=='p2' else []), interactive=False, verbosity=1)
    if settings.CENTRAL_ENABLED:
        from central.sql_install import grant_runtime
        with transaction.atomic(), connection.cursor() as c:
            grant_runtime(c)
    call_command('makemigrations', check=True, dry_run=True, verbosity=1)
    from django.db.migrations.loader import MigrationLoader
    loader = MigrationLoader(connection)
    before['migrations'] = sorted(a + '.' + n for a, n in loader.applied_migrations)
    before['phase'] = os.environ['BASEWORK_P3_PHASE']
    (RUN / ('migrations-' + before['phase'] + '.json')).write_text(json.dumps(before, indent=2))
    print('PASS: миграции и ACL применены в ' + before['phase'])


if __name__ == '__main__':
    import sys
    {'bootstrap': bootstrap, 'migrate': migrate, 'migrate-p2': migrate}[sys.argv[1]]()
