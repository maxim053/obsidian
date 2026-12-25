"""Проверка обновления прежней схемы только в новом синтетическом экземпляре П2."""
import hashlib
import json
import sys
from pathlib import Path
from unittest.mock import patch
from tools.p2_database import RUN, verify


TABLES = ('ownership_user', 'basework_administrator', 'central_assignment', 'central_role',
          'central_profile', 'account_security_authenticator', 'account_security_accountsession',
          'central_audit', 'central_application')


def baseline_migrate():
    import django
    django.setup()
    from django.db import connection, transaction
    from django.db.migrations.executor import MigrationExecutor
    from tools import access_web_grants as acl
    verify(connection, 'mw_beta_migrator')
    with connection.cursor() as cursor:
        cursor.execute("SELECT to_regclass('public.django_migrations')")
        if cursor.fetchone() != (None,):
            raise RuntimeError('База не пуста')
    executor = MigrationExecutor(connection)
    targets = [node for node in executor.loader.graph.leaf_nodes() if node[0] not in {'central', 'basework'}]
    executor.migrate(targets + [('basework', '0005_user_administration')])
    with transaction.atomic(), connection.cursor() as cursor:
        for table in (*acl.READ_TABLES, 'basework_identitybinding', 'basework_federatedsession', 'basework_applicationaccess'):
            cursor.execute('GRANT SELECT ON public.' + table + ' TO mw_beta_web')
        acl.apply_fresh(cursor, acl.MAIN_ROLE)
        from tools.isolation_web_contract import apply as isolation
        from tools.financial_web_contract import apply as finance
        from tools.basework_user_admin_contract import apply as admin
        isolation(cursor, Path('/run/secrets/isolation_signing_key').read_bytes())
        finance(cursor)
        admin(cursor)
    MigrationExecutor(connection).migrate([('central', '0013_scheduled_jobs')])
    from central.sql_install import grant_runtime
    with transaction.atomic(), connection.cursor() as cursor:
        grant_runtime(cursor)
    print('PASS: исходная синтетическая схема до иерархии подготовлена')


def baseline_seed():
    import django
    django.setup()
    from django.db import connection
    from basework.models import Administrator
    from tools.p2_seed import main as seed
    verify(connection, 'mw_beta_migrator')

    def old_create(*, user):
        with connection.cursor() as cursor:
            cursor.execute('INSERT INTO basework_administrator(id,user_id,created_at,revoked_at) '
                           'VALUES(gen_random_uuid(),%s,clock_timestamp(),NULL)', [user.pk])

    with patch.object(Administrator.objects, 'create', side_effect=old_create):
        seed()
    fixture = json.loads((RUN / 'synthetic-fixture.json').read_text())
    actor = fixture['users']['main']['id']
    with connection.cursor() as cursor:
        cursor.execute("""INSERT INTO central_audit(id,revision,actor_id,operation,application_id,details,occurred_at)
          SELECT gen_random_uuid(),value,%s::uuid,'profile','basework',
            jsonb_build_object('user',%s::text,'name','Старое событие'),clock_timestamp()
          FROM central_revision WHERE id=1 RETURNING id""", [actor, actor])
        event_id = str(cursor.fetchone()[0])
    (RUN / 'admin-upgrade-event.txt').write_text(event_id, encoding='utf-8')
    print('PASS: создано историческое событие без снимка прежнего значения')


def digests(connection):
    result = {}
    with connection.cursor() as cursor:
        for table in TABLES:
            cursor.execute('SELECT coalesce(jsonb_agg(to_jsonb(t)-\'is_primary\' '
                           "ORDER BY (to_jsonb(t)-'is_primary')::text),'[]'::jsonb) FROM public." + table + ' t')
            rows = cursor.fetchone()[0]
            raw = json.dumps(rows, ensure_ascii=True, sort_keys=True, separators=(',', ':')).encode()
            result[table] = {'count': len(rows), 'sha256': hashlib.sha256(raw).hexdigest()}
    return result


def snapshot():
    import django
    django.setup()
    from django.db import connection
    verify(connection, 'mw_beta_migrator')
    path = RUN / 'admin-upgrade-baseline.json'
    if path.exists():
        raise RuntimeError('Исходный снимок уже существует')
    path.write_text(json.dumps(digests(connection), ensure_ascii=False, indent=2), encoding='utf-8')
    print('PASS: контрольные суммы синтетических таблиц сохранены')


def compare():
    import django
    django.setup()
    from django.db import connection
    from django.test import Client
    from ownership.models import User
    from account_security.models import Authenticator
    from basework.tests.test_user_admin import login
    verify(connection, 'mw_beta_migrator')
    before = json.loads((RUN / 'admin-upgrade-baseline.json').read_text())
    after = digests(connection)
    if before != after:
        differences = [name for name in TABLES if before[name] != after[name]]
        raise AssertionError('Изменились синтетические данные: ' + ', '.join(differences))
    with connection.cursor() as cursor:
        cursor.execute('SELECT count(*),bool_and(is_primary) FROM basework_administrator WHERE revoked_at IS NULL')
        if cursor.fetchone() != (2, True):
            raise AssertionError('Действующие главные не сохранили прежний уровень')
    print('PASS: синтетические учётные данные, права и старая история совпали до и после')
    fixture = json.loads((RUN / 'synthetic-fixture.json').read_text())
    user = User.objects.get(pk=fixture['users']['main']['id'])
    device = Authenticator.objects.get(pk=fixture['users']['main']['factor_id'])
    connection.close()
    connection.settings_dict.update(USER='mw_beta_web', PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection, 'mw_beta_web')
    client = Client(enforce_csrf_checks=True, REMOTE_ADDR='127.0.18.1')
    if login(client, user, fixture['users']['main']['password'], device).status_code != 302:
        raise AssertionError('Синтетический главный не вошёл после обновления')
    state = client.get('/api/v1/central/state', secure=True).json()
    event_id = (RUN / 'admin-upgrade-event.txt').read_text().strip()
    if not state['primary'] or not any(str(item['id']) == event_id for item in state['audit']):
        raise AssertionError('Старое событие или статус главного недоступны')
    token = client.get('/auth/csrf', secure=True).json()['csrfToken']
    response = client.post('/api/v1/central/undo', json.dumps({'event': event_id, 'revision': state['revision']}),
                           content_type='application/json', secure=True, HTTP_ORIGIN='https://testserver',
                           HTTP_X_CSRFTOKEN=token)
    if response.status_code != 409:
        raise AssertionError('Историческое событие без снимка ошибочно разрешено отменить')
    print('PASS: прежний главный вошёл; старая запись видна и не отменяется без снимка')


if __name__ == '__main__':
    {'baseline-migrate': baseline_migrate, 'baseline-seed': baseline_seed,
     'snapshot': snapshot, 'compare': compare}[sys.argv[1]]()
