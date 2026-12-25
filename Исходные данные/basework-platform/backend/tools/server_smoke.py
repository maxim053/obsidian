"""Критический HTTPS-прогон нового серверного П7; секреты остаются в runtime."""
import time
import uuid
from tools.server_network import Scenario, HTTPS, ORIGINS


def main(apps=('faq', 'rooms')):
    s = Scenario('server-smoke')
    status, _ = HTTPS().request('/api/v1/health/ready')
    s.check(status == 200, 'Готовность центра с RLS', http=status)
    root = s.login('reserve' if apps == ('rooms',) else 'main')
    employee_key = 'other' if apps == ('rooms',) else 'employee'
    employee = s.login(employee_key)
    reader = s.login('reader')
    unassigned = s.login('unassigned')
    s.check(True, 'Штатный вход главного с MFA и сотрудников без MFA')
    root.state()
    for app in apps:
        if app == 'rooms' and len(apps) > 1:
            # Принятая политика смены прав отзывает все сессии субъекта.
            employee = s.login('employee')
        read_path = '/api/faq/read' if app == 'faq' else '/api/booking/read'
        server, grant, exchange = s.launch(employee, app)
        def request(path, body):
            return server.request(path, body, headers={'Origin': ORIGINS[app]}, token=grant['token'])
        status, value = request(read_path, {})
        s.check(status == 200, 'Чтение сотрудника: ' + app, http=status)
        s.check(grant['user']['id'] == s.fixture['users'][employee_key]['id'], 'Центральный UUID: ' + app)
        st, _ = server.request('/api/exchange', exchange, headers={'Origin': ORIGINS[app]})
        s.check(st == 403, 'Одноразовый обмен: ' + app, http=st)
        if app == 'faq':
            doc = value['document']
            payload = {k: doc[k] for k in ('version', 'items', 'people')}
            payload['operation'] = str(uuid.uuid4())
            st, v = request('/api/faq/save', payload)
            s.check(st == 403 and v.get('error') == 'read_only', 'Выключенная запись FAQ при корректном запросе', http=st)
        else:
            payload = {'operation': str(uuid.uuid4()), 'roomId': value['rooms'][0]['id'], 'title': 'Синтетическая проверка П7',
                       'occurrences': [{'start': '2026-11-09T09:00:00+03:00', 'end': '2026-11-09T09:30:00+03:00'}]}
            st, v = request('/api/booking/create', payload)
            s.check(st == 403 and v.get('error') == 'writes_disabled', 'Выключенная запись Rooms при корректном запросе', http=st)
        other, token, _ = s.launch(reader, app)
        st, _ = other.request(read_path, {}, headers={'Origin': ORIGINS[app]}, token=token['token'])
        s.check(st == 200, 'Чтение по роли читателя: ' + app)
        p = {'app': app, 'origin': ORIGINS[app], 'attempt': 'x' * 43, 'challenge': 'a' * 64, 'channel': 'c' * 32, 'contract': 1}
        st, _ = unassigned.post('/api/v1/central/launch', p)
        s.check(st == 403, 'Без назначения доступ закрыт: ' + app, http=st)
        st, _ = request(read_path, {'owner': s.fixture['users']['main']['id']})
        s.check(st == 400, 'Подмена owner отклонена: ' + app, http=st)
        valid_redeem = s.direct_launch(employee, app)
        st, _ = s.internal(app, 'redeem', valid_redeem, credential=s.fixture['applications']['rooms' if app == 'faq' else 'faq'])
        s.check(st == 403, 'Ключ соседнего приложения отклонён: ' + app, http=st)
        st, _ = s.internal(app, 'redeem', valid_redeem)
        s.check(st == 200, 'Корректный запрос принят своим ключом: ' + app, http=st)
        rule = {'application': app, 'user': s.fixture['users'][employee_key]['id'], 'action': 'open',
                'effect': 'deny', 'scope_type': '', 'scope_id': '', 'active': True}
        last_allowed = time.time()
        s.check(request(read_path, {})[0] == 200, 'Последнее разрешённое чтение: ' + app)
        start = time.time()
        st, result = root.change('rule', rule)
        committed = time.time()
        s.check(st == 200, 'Личный запрет принят: ' + app)
        st, _ = request(read_path, {})
        denied = time.time()
        s.check(st in (401, 403) and denied - committed <= 60, 'Отзыв прямого API: ' + app,
                last_allowed=last_allowed, commit_started=start, commit_confirmed=committed,
                first_denied=denied, elapsed_ms=round((denied-committed)*1000, 2))
        st, _ = root.change('rule', {**rule, 'id': result['id'], 'active': False})
        s.check(st == 200 and request(read_path, {})[0] in (401, 403), 'Старый допуск не ожил после снятия запрета: ' + app)
    print('PASS: ' + str(len(s.results)) + ' критических серверных проверок')


if __name__ == '__main__':
    import sys
    main(('rooms',) if sys.argv[1:] == ['rooms'] else ('faq', 'rooms'))
