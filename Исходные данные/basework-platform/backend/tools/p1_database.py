"""Только новый кластер П1; проверка адреса и владельца перед DDL."""
import os
import json
from pathlib import Path
import psycopg
from psycopg import sql

PROJECT='basework-p1-20261102'
def expect(value, label):
    if not value:
        raise RuntimeError(label)

def marker():
    expect(os.environ.get('BASEWORK_P1_CLUSTER')==PROJECT, 'Не тот профиль')
    expect(json.loads(Path('/run/basework-p1/manifest.json').read_text())=={
        'project':PROJECT,'synthetic_only':True}, 'Не тот экземпляр')

def bootstrap():
    marker()
    with psycopg.connect(host='postgres',port=5432,dbname='mw_beta',user='mw_beta_bootstrap',
            password=Path('/run/secrets/db_bootstrap_password').read_text().strip()) as conn:
        expect(conn.execute("SELECT current_database(),session_user,current_setting('cluster_name'),inet_server_port()").fetchone()
               ==('mw_beta','mw_beta_bootstrap',PROJECT,5432), 'Адрес/БД/роль/кластер не совпали')
        expect(conn.execute("SELECT count(*) FROM pg_tables WHERE schemaname='public'").fetchone()==(0,), 'База не новая')
        expect(conn.execute("SELECT count(*) FROM pg_roles WHERE rolname IN ('mw_beta_web','mw_beta_migrator')").fetchone()==(0,), 'Роли уже существуют')
        for database in ('mw_beta','postgres','template1'):
            conn.execute(sql.SQL('REVOKE CONNECT,TEMPORARY ON DATABASE {} FROM PUBLIC').format(sql.Identifier(database)))
        conn.execute('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
        for role, secret in [('mw_beta_migrator','db_migrator_password'),('mw_beta_web','db_web_password')]:
            conn.execute(sql.SQL('CREATE ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD {}').format(
                sql.Identifier(role),sql.Literal(Path('/run/secrets/'+secret).read_text().strip())))
            conn.execute(sql.SQL('GRANT CONNECT ON DATABASE mw_beta TO {}').format(sql.Identifier(role)))
            conn.execute(sql.SQL('GRANT USAGE ON SCHEMA public TO {}').format(sql.Identifier(role)))
        conn.execute('ALTER SCHEMA public OWNER TO mw_beta_migrator')
        conn.execute('CREATE SCHEMA mw_isolation AUTHORIZATION mw_beta_migrator')
    print('PASS: новый кластер, БД, роли и адрес проверены до миграций')

def verify_instance():
    marker()
    from django.db import connection
    from django.conf import settings
    expected_role='mw_beta_migrator' if settings.EFFECTIVE['mode']=='migrate' else 'mw_beta_web'
    with connection.cursor() as c:
        c.execute("SELECT current_database(),session_user,current_user,current_setting('cluster_name'),inet_server_port()")
        expect(c.fetchone()==('mw_beta',expected_role,expected_role,PROJECT,5432),'Неверный экземпляр/роль')
        c.execute('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolreplication FROM pg_roles WHERE rolname=current_user')
        expect(c.fetchone()==(False,False,False,False,False),'Привилегированная роль')

def migrate():
    import django
    django.setup()
    from django.core.management import call_command
    from django.db import connection,transaction
    from tools import access_web_grants as acl
    verify_instance()
    with connection.cursor() as c:
        c.execute("SELECT to_regclass('public.django_migrations')")
        expect(c.fetchone()==(None,), 'Миграции только на новой БД')
    call_command('migrate',interactive=False,verbosity=1)
    with transaction.atomic(),connection.cursor() as c:
        for table in (*acl.READ_TABLES,'basework_identitybinding','basework_federatedsession','basework_applicationaccess'):
            c.execute('GRANT SELECT ON public.'+table+' TO mw_beta_web')
        acl.apply_fresh(c,acl.MAIN_ROLE)
        from tools.isolation_web_contract import apply as isolation
        from tools.financial_web_contract import apply as finance
        from tools.basework_user_admin_contract import apply as admin
        isolation(c,Path('/run/secrets/isolation_signing_key').read_bytes())
        finance(c)
        admin(c)
    call_command('makemigrations',check=True,dry_run=True,verbosity=1)
    from django.db.migrations.loader import MigrationLoader
    loader=MigrationLoader(connection)
    graph={app+'.'+name:[a+'.'+n for a,n in migration.dependencies] for (app,name),migration in loader.disk_migrations.items()}
    Path('/run/basework-p1/migration-graph.json').write_text(json.dumps(graph,ensure_ascii=False,indent=2))
    print('PASS: замкнутый граф миграций и ACL применены')

if __name__=='__main__':
    import sys
    {'bootstrap':bootstrap,'migrate':migrate}[sys.argv[1]]()
