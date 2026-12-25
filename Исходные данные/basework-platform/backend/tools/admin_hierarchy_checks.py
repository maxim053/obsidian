"""Проверки иерархии и отмены только на новом синтетическом экземпляре П2."""
import json
import uuid
from pathlib import Path
from urllib.parse import urlencode


def main():
    import django
    django.setup()
    from django.db import connection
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
        (RUN / ('admin-hierarchy-' + suffix + '.json')).write_text(
            json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
        print(('PASS: ' if condition else 'FAIL: ') + name, flush=True)
        if not condition:
            raise AssertionError(name)

    def client(key, address):
        result = Client(enforce_csrf_checks=True, REMOTE_ADDR=address)
        response = login(result, users[key], fixture['users'][key]['password'], devices.get(key))
        check(response.status_code == 302, 'Вход ' + key)
        return result

    root = client('main', '127.0.16.1')
    app_admin = client('faq-admin', '127.0.16.2')

    def state():
        response = root.get('/api/v1/central/state', secure=True)
        check(response.status_code == 200, 'Состояние доступно главному')
        return response.json()

    def post(who, route, payload, csrf=True):
        token = who.get('/auth/csrf', secure=True).json()['csrfToken']
        return who.post('/api/v1/central/' + route, json.dumps(payload), content_type='application/json',
                        secure=True, HTTP_ORIGIN='https://testserver',
                        **({'HTTP_X_CSRFTOKEN': token} if csrf else {}))

    def change(who, operation, payload):
        return post(who, 'change', {'operation': operation, 'payload': payload, 'revision': state()['revision']})

    def explain(user, app, action):
        return post(root, 'explain', {'user': str(user.pk), 'application': app, 'action': action,
                                     'resource_type': '', 'resource_id': ''}).json()

    check(change(root, 'main_admin', {'user': str(users['employee'].pk), 'active': True}).status_code == 403,
          'Главный администратор требует подключённую MFA')
    check(change(root, 'administrator', {'user': str(users['employee'].pk), 'active': True}).status_code == 200,
          'Главный назначает администратора без MFA')
    admin = client('employee', '127.0.16.3')
    admin_state = admin.get('/api/v1/central/state', secure=True).json()
    check(admin_state['main'] and not admin_state['primary'], 'Новый администратор не является главным')
    confirm = admin.get('/auth/security/confirm/', secure=True)
    check(confirm.status_code == 200 and b'id_token' not in confirm.content,
          'Обычному администратору без MFA не показывается поле кода')
    token = admin.get('/auth/csrf', secure=True).json()['csrfToken']
    confirm = admin.post('/auth/security/confirm/', urlencode({'password': fixture['users']['employee']['password']}),
                         content_type='application/x-www-form-urlencoded', secure=True,
                         HTTP_ORIGIN='https://testserver', HTTP_X_CSRFTOKEN=token)
    check(confirm.status_code == 302, 'Повторное подтверждение по одному паролю')
    check(b'id_token' in root.get('/auth/security/confirm/', secure=True).content,
          'Подтверждение главного администратора сохраняет второй фактор')
    check(all(explain(users['employee'], app, action)['allowed'] for app, action in
              [('faq', 'open'), ('faq', 'edit'), ('rooms', 'booking.update_any')]),
          'Администратор получает действия подключённых приложений')
    root_id, reserve_id, admin_id = (str(users[key].pk) for key in ('main', 'reserve', 'employee'))
    role = next(item['id'] for item in state()['roles'] if item['application_id'] == 'faq' and item['code'] == 'reader')
    group_response = change(root, 'group', {'name': 'Защита ' + suffix, 'members': [reserve_id], 'active': True})
    check(group_response.status_code == 200, 'Создана группа с главным администратором')
    group = group_response.json()['id']
    protected = [
        ('block', {'user': reserve_id, 'active': False}),
        ('sessions', {'user': reserve_id}),
        ('main_admin', {'user': reserve_id, 'active': False}),
        ('main_admin', {'user': admin_id, 'active': True}),
        ('administrator', {'user': str(users['unassigned'].pk), 'active': True}),
        ('app_admin', {'user': reserve_id, 'application': 'faq', 'active': True}),
        ('rule', {'application': 'faq', 'user': reserve_id, 'action': 'read', 'effect': 'deny',
                  'scope_type': '', 'scope_id': '', 'active': True}),
        ('group', {'id': group, 'name': 'Изменение ' + suffix, 'members': [], 'active': True}),
        ('assignment', {'application': 'faq', 'role': role, 'user': None, 'group': group,
                        'scope_type': '', 'scope_id': '', 'active': True}),
        ('role', {'id': role, 'application': 'faq', 'code': 'reader', 'name': 'Изменённая роль',
                  'actions': ['open'], 'active': True}),
        ('credential_rotate', {'application': 'faq', 'overlap_seconds': 0}),
        ('application', {'application': 'faq', 'enabled': False,
                         'registration_revision': next(item['revision'] for item in state()['applications'] if item['id'] == 'faq')}),
    ]
    for operation, payload in protected:
        before = state()['revision']
        response = change(admin, operation, payload)
        check(response.status_code == 403 and state()['revision'] == before,
              'Запрещён обход защиты: ' + operation)
    response = change(app_admin, 'rule', {'application': 'faq', 'user': root_id, 'action': 'read',
                                         'effect': 'deny', 'scope_type': '', 'scope_id': '', 'active': True})
    check(response.status_code == 403, 'Администратор приложения не запрещает действие главному')

    response = change(admin, 'user', {'username': 'p2-hierarchy-' + suffix, 'name': 'Новый сотрудник'})
    check(response.status_code == 200, 'Администратор создаёт сотрудника')
    target = response.json()['user']
    payload = {'application': 'faq', 'role': role, 'user': target, 'group': None,
               'scope_type': '', 'scope_id': '', 'active': True}
    response = change(admin, 'assignment', payload)
    check(response.status_code == 200, 'Администратор назначает роль сотруднику')
    assignment = response.json()['id']
    events = state()['audit']
    event = next(row for row in events if row['operation'] == 'assignment' and row['details'].get('id') == assignment)
    check(event['actor_id'] == admin_id and event['details']['before'] is None
          and event['details']['after']['active'], 'История содержит автора и состояние до и после')
    response = post(root, 'undo', {'event': event['id'], 'revision': state()['revision']})
    check(response.status_code == 200, 'Главный отменяет назначение роли')
    check(not next(row for row in state()['assignments'] if row['id'] == assignment)['active'],
          'Отменённое назначение стало неактивным')
    check(post(root, 'undo', {'event': event['id'], 'revision': state()['revision']}).status_code == 409,
          'Повторная отмена не применяется')
    check(post(admin, 'undo', {'event': event['id'], 'revision': state()['revision']}).status_code == 403,
          'Обычный администратор не отменяет историю')

    check(change(admin, 'profile', {'user': target, 'name': 'Имя А'}).status_code == 200,
          'Администратор меняет имя')
    old_event = next(row for row in state()['audit'] if row['operation'] == 'profile' and row['details'].get('user') == target)
    check(change(root, 'profile', {'user': target, 'name': 'Имя Б'}).status_code == 200,
          'Главный вносит последующую правку')
    check(post(root, 'undo', {'event': old_event['id'], 'revision': state()['revision']}).status_code == 409,
          'Отмена не перезаписывает последующую правку')
    check(next(row['name'] for row in state()['users'] if row['id'] == target) == 'Имя Б',
          'Последующая правка сохранена')

    for index in range(52):
        response = change(admin, 'profile', {'user': target, 'name': 'История ' + str(index)})
        if response.status_code != 200:
            raise AssertionError('Не создана тестовая история: ' + str(index))
    first = state()
    check(bool(first['audit_next']), 'Для длинной истории доступна следующая страница')
    second = root.get('/api/v1/central/history', {'cursor': first['audit_next']}, secure=True)
    check(second.status_code == 200 and bool(second.json()['events']), 'Следующая страница истории загружается')
    check(not ({row['id'] for row in first['audit']} & {row['id'] for row in second.json()['events']}),
          'Страницы истории не повторяют события')
    check(post(root, 'undo', {'event': old_event['id'], 'revision': state()['revision']}, csrf=False).status_code == 403,
          'Отмена защищена CSRF')

    check(change(root, 'block', {'user': reserve_id, 'active': False}).status_code == 200,
          'Главный может заблокировать другого главного')
    check(change(root, 'block', {'user': root_id, 'active': False}).status_code == 409,
          'Последний действующий главный остаётся защищён')
    check(change(root, 'block', {'user': reserve_id, 'active': True}).status_code == 200,
          'Второй главный восстановлен')
    check(change(root, 'administrator', {'user': admin_id, 'active': False}).status_code == 200,
          'Главный снимает роль администратора')
    check(admin.get('/api/v1/central/state', secure=True).status_code == 403,
          'Старая административная сессия отозвана')
    check(not explain(users['employee'], 'faq', 'edit')['allowed'], 'После отзыва не осталось общего доступа к действиям')
    check(change(root, 'administrator', {'user': str(users['voluntary'].pk), 'active': True}).status_code == 200,
          'Администратором можно назначить сотрудника с добровольной MFA')
    optional = client('voluntary', '127.0.16.4')
    check(optional.get('/api/v1/central/state', secure=True).status_code == 200,
          'Ранее подключённая добровольная MFA продолжает работать')
    check(b'id_token' in optional.get('/auth/security/confirm/', secure=True).content,
          'Для добровольной MFA поле кода сохранено')
    check(change(root, 'administrator', {'user': str(users['voluntary'].pk), 'active': False}).status_code == 200,
          'Тестовое назначение с добровольной MFA снято')
    print('Итог: ' + str(len(results)) + ' проверок на синтетическом PostgreSQL', flush=True)


if __name__ == '__main__':
    main()
