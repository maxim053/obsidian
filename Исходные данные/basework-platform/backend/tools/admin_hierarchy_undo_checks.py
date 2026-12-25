"""Проверка отмены разных прав на синтетическом PostgreSQL."""
import json
import uuid
from pathlib import Path


def main():
    import django
    django.setup()
    from django.db import connection, transaction, DatabaseError
    from django.test import Client
    from ownership.models import User
    from account_security.models import Authenticator
    from basework.tests.test_user_admin import login
    from tools.p2_database import RUN, verify

    verify(connection, 'mw_beta_migrator')
    fixture = json.loads((RUN / 'synthetic-fixture.json').read_text())
    users = {key: User.objects.get(pk=value['id']) for key, value in fixture['users'].items()}
    devices = {key: Authenticator.objects.get(pk=value['factor_id'])
               for key, value in fixture['users'].items() if 'factor_id' in value}
    connection.close()
    connection.settings_dict.update(USER='mw_beta_web', PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection, 'mw_beta_web')
    results = []
    suffix = uuid.uuid4().hex[:8]

    def check(condition, name):
        results.append({'check': name, 'status': 'PASS' if condition else 'FAIL'})
        (RUN / ('admin-undo-' + suffix + '.json')).write_text(
            json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
        print(('PASS: ' if condition else 'FAIL: ') + name, flush=True)
        if not condition:
            raise AssertionError(name)

    root = Client(enforce_csrf_checks=True, REMOTE_ADDR='127.0.17.1')
    check(login(root, users['main'], fixture['users']['main']['password'], devices['main']).status_code == 302,
          'Главный вошёл с MFA')

    def state():
        response = root.get('/api/v1/central/state', secure=True)
        if response.status_code != 200:
            raise AssertionError('Нет состояния главного')
        return response.json()

    def post(path, payload):
        token = root.get('/auth/csrf', secure=True).json()['csrfToken']
        return root.post('/api/v1/central/' + path, json.dumps(payload), content_type='application/json',
                         secure=True, HTTP_ORIGIN='https://testserver', HTTP_X_CSRFTOKEN=token)

    def change(operation, payload):
        response = post('change', {'operation': operation, 'payload': payload, 'revision': state()['revision']})
        if response.status_code != 200:
            raise AssertionError('Не выполнена подготовка ' + operation + ': ' + str(response.status_code))
        return response.json()

    def event(operation, identifier=None):
        return next(row for row in state()['audit'] if row['operation'] == operation
                    and (identifier is None or row['details'].get('id') == identifier))

    def undo(row):
        return post('undo', {'event': row['id'], 'revision': state()['revision']})

    def forbidden(statement):
        try:
            with transaction.atomic(), connection.cursor() as cursor:
                cursor.execute(statement)
        except DatabaseError as exc:
            return getattr(exc.__cause__, 'sqlstate', '') == '42501'
        return False

    check(forbidden("SELECT central_history_state('block','{}'::jsonb,gen_random_uuid())"),
          'Внутренний снимок нельзя вызывать от имени runtime')
    check(forbidden('SELECT central_undo(gen_random_uuid(),1)'),
          'Отмена без подписанного контекста закрыта')

    target = change('user', {'username': 'p2-undo-' + suffix, 'name': 'Исходное имя'})['user']
    change('profile', {'user': target, 'name': 'Новое имя'})
    check(undo(event('profile')).status_code == 200 and
          next(row['name'] for row in state()['users'] if row['id'] == target) == 'Исходное имя',
          'Отменяется изменение профиля')
    change('block', {'user': target, 'active': False})
    check(undo(event('block')).status_code == 200 and
          next(row['active'] for row in state()['users'] if row['id'] == target),
          'Отменяется блокировка')

    reader = next(row['id'] for row in state()['roles'] if row['application_id'] == 'faq' and row['code'] == 'reader')
    rule = {'application': 'faq', 'user': target, 'action': 'read', 'effect': 'deny',
            'scope_type': '', 'scope_id': '', 'active': True}
    rule_id = change('rule', rule)['id']
    check(undo(event('rule', rule_id)).status_code == 200 and
          not next(row['active'] for row in state()['rules'] if row['id'] == rule_id),
          'Отменяется личное правило')

    role_data = {'application': 'faq', 'code': 'undo_' + suffix, 'name': 'Роль до',
                 'actions': ['open', 'read'], 'active': True}
    role_id = change('role', role_data)['id']
    change('role', {**role_data, 'id': role_id, 'name': 'Роль после', 'actions': ['open']})
    check(undo(event('role', role_id)).status_code == 200 and
          next(row['actions'] for row in state()['roles'] if row['id'] == role_id) == ['open', 'read'],
          'Восстанавливается прежняя роль')

    group_id = change('group', {'name': 'Группа ' + suffix, 'members': [], 'active': True})['id']
    change('group', {'id': group_id, 'name': 'Группа ' + suffix, 'members': [target], 'active': True})
    check(undo(event('group', group_id)).status_code == 200 and
          next(row['members'] for row in state()['groups'] if row['id'] == group_id) == [],
          'Восстанавливается прежний состав группы')

    change('app_admin', {'application': 'faq', 'user': target, 'active': True})
    check(undo(event('app_admin')).status_code == 200 and
          not any(row['user_id'] == target and row['application_id'] == 'faq' for row in state()['app_admins']),
          'Отменяется назначение администратора приложения')

    current = next(row for row in state()['applications'] if row['id'] == 'faq')
    change('application', {'application': 'faq', 'enabled': False, 'registration_revision': current['revision']})
    check(undo(event('application')).status_code == 200 and
          next(row['enabled'] for row in state()['applications'] if row['id'] == 'faq'),
          'Восстанавливается состояние приложения')

    current = next(row for row in state()['applications'] if row['id'] == 'faq')
    prepared = fixture['applications']['faq']
    change('activate', {'application': 'faq', 'prepared': prepared['prepared'], 'digest': prepared['digest'],
                        'enabled': False, 'registration_revision': current['revision']})
    check(undo(event('activate')).status_code == 200 and
          next(row['enabled'] for row in state()['applications'] if row['id'] == 'faq'),
          'Восстанавливается прежнее подключение приложения')

    change('group', {'id': group_id, 'name': 'Группа ' + suffix, 'members': [target], 'active': True})
    old_group = event('group', group_id)
    change('assignment', {'application': 'faq', 'role': reader, 'user': None, 'group': group_id,
                          'scope_type': '', 'scope_id': '', 'active': True})
    check(undo(old_group).status_code == 409 and
          next(row['members'] for row in state()['groups'] if row['id'] == group_id) == [target],
          'Отмена группы не нарушает последующее назначение')

    fresh_user = change('user', {'username': 'p2-undo-new-' + suffix, 'name': 'Новый'})['user']
    creation = next(row for row in state()['audit'] if row['operation'] == 'user' and row['details'].get('user') == fresh_user)
    check(undo(creation).status_code == 200 and
          not next(row['active'] for row in state()['users'] if row['id'] == fresh_user),
          'Отмена создания блокирует аккаунт без удаления')
    print('Итог: ' + str(len(results)) + ' проверок отмены и SQL-границ', flush=True)


if __name__ == '__main__':
    main()
