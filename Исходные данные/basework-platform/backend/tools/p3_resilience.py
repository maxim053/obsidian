"""Реальная остановка собственного центра, отказ и долговечность отзыва приложений."""
import json
import sqlite3
import subprocess
import time
from contextlib import ExitStack, closing, contextmanager
from tools.p3_network import Scenario, HTTPS, RUN, ROOT, PORTS


@contextmanager
def locked_application_writes():
    with ExitStack() as locks:
        for app, project, database in (('faq', 'basework-faq', 'identity.sqlite3'),
                                       ('rooms', 'basework-rooms', 'data/rooms.sqlite3')):
            runtime = ROOT.parent / project / 'runtime/p3'
            marker = json.loads((runtime / 'instance.json').read_text())
            if marker != {'project': 'basework-p3-20261103', 'application': app, 'synthetic_only': True}:
                raise RuntimeError('Неверный экземпляр ' + app)
            db = locks.enter_context(closing(sqlite3.connect((runtime / database).as_uri() + '?mode=rw', uri=True)))
            db.execute('BEGIN IMMEDIATE')
        yield


def deny_while_locked(s):
    root = s.login('main')
    employee = s.login('other')
    grants = {app: s.launch(employee, app) for app in PORTS}
    for app, (server, grant, _) in grants.items():
        s.check(server.request('/api/p2/read', token=grant['token'])[0] == 200, 'Допуск до запрета: ' + app)
    rule = {'application': 'faq', 'user': s.fixture['users']['other']['id'], 'action': 'open',
            'effect': 'deny', 'scope_type': '', 'scope_id': '', 'active': True}
    with locked_application_writes():
        status, result = root.change('rule', rule)
        s.check(status == 200, 'Центр подтвердил личный запрет', http=status)
        try:
            for app, (server, grant, _) in grants.items():
                started = time.monotonic()
                status, body = server.request('/api/p2/read', token=grant['token'])
                elapsed = round((time.monotonic() - started) * 1000)
                s.check(status == 403 and body == {'error': 'access_denied'} and elapsed < 3000,
                        'При занятой предметной базе получен явный отказ: ' + app, http=status, elapsed_ms=elapsed)
                s.check(server.request('/api/p2/read', token=grant['token'])[0] == 401,
                        'Повтор отклонён при удерживаемой блокировке: ' + app)
        finally:
            status, _ = root.change('rule', {**rule, 'active': False, 'id': result['id']})
            s.check(status == 200, 'Снят только тестовый запрет')
    for app, (server, grant, _) in grants.items():
        s.check(grant['expires'] > time.time() and server.request('/api/p2/read', token=grant['token'])[0] == 401,
                'После возврата права старый допуск закрыт до истечения срока: ' + app)


def main():
    import sys
    action=sys.argv[1];s=Scenario('resilience-'+action)
    private=RUN/'resilience-private.json'
    if action=='deny-with-write-lock':
        deny_while_locked(s)
    elif action in {'outage', 'outage-with-write-lock'}:
        entry=s.fixture['users']['other']
        client=HTTPS();client.login(entry)
        opened={app:s.launch(client,app) for app in PORTS}
        saved={app:{'old':value[1]} for app,value in opened.items()}
        started_ms=int(time.time()*1000)
        compose=['docker','compose','-f',str(RUN/'compose.json')]
        subprocess.run([*compose,'stop','web'],check=True,capture_output=True)
        try:
            with ExitStack() as locks:
                if action == 'outage-with-write-lock':
                    locks.enter_context(locked_application_writes())
                for app,(server,value,_) in opened.items():
                    started = time.monotonic()
                    status,data=server.request('/api/p2/read',token=value['token'])
                    elapsed = round((time.monotonic() - started) * 1000)
                    s.check(status==503 and data == {'error': 'center_unavailable'} and elapsed < 4500,
                            'Недоступность центра даёт 503 без данных: '+app, http=status, elapsed_ms=elapsed)
                time.sleep(15)
        finally:
            subprocess.run([*compose,'up','-d','--no-deps','web'],check=True,capture_output=True)
        for _ in range(30):
            try:
                if HTTPS().request('/api/v1/health/ready',timeout=2)[0]==200:break
            except Exception:time.sleep(.2)
        else:raise AssertionError('Центр не восстановил readiness')
        for app,(server,value,_) in opened.items():
            s.check(server.request('/api/p2/read',token=value['token'])[0]==401,'Связь восстановлена, прежний допуск закрыт: '+app)
            _,new,_=s.launch(client,app);saved[app]['new']=new
            s.check(server.request('/api/p2/read',token=new['token'])[0]==200,'После явного нового обмена чтение разрешено: '+app)
        private.write_text(json.dumps(saved,indent=2),encoding='utf-8')
        (RUN/'outage-proof.json').write_text(json.dumps({'started_ms':started_ms,'center_restored_ms':int(time.time()*1000)},indent=2),encoding='utf-8')
    elif action=='after-app-restart':
        saved=json.loads(private.read_text())
        for app,value in saved.items():
            server=HTTPS('https://127.0.0.1:'+str(PORTS[app]))
            s.check(value['old']['expires']>time.time(),'Проверка отзыва до естественного истечения допуска: '+app)
            s.check(server.request('/api/p2/read',token=value['old']['token'])[0]==401,'Перезапуск не оживляет отозванный допуск: '+app)
            status,payload=server.request('/api/p2/read',token=value['new']['token'])
            s.check(status==200 and payload['identity']['internal_id']==value['new']['internalId'],'Собственная личность и актуальный допуск пережили перезапуск: '+app)
    else:raise RuntimeError('Неизвестное действие')


if __name__=='__main__':main()
