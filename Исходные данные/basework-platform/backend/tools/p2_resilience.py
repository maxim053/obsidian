"""Реальная остановка собственного центра, отказ и долговечность отзыва приложений."""
import json
import subprocess
import time
from p2_network import Scenario, HTTPS, RUN, ROOT, PORTS


def main():
    import sys
    action=sys.argv[1];s=Scenario('resilience-'+action)
    private=RUN/'resilience-private.json'
    if action=='outage':
        entry=json.loads((RUN/'browser-scenarios.json').read_text(encoding='utf-8'))['users']['renewal']
        client=HTTPS();client.login(entry)
        opened={app:s.launch(client,app) for app in PORTS}
        saved={app:{'old':value[1]} for app,value in opened.items()}
        started_ms=int(time.time()*1000)
        compose=['docker','compose','-f',str(RUN/'compose.json')]
        subprocess.run([*compose,'stop','web'],check=True,capture_output=True)
        try:
            for app,(server,value,_) in opened.items():
                status,data=server.request('/api/p2/read',token=value['token'])
                s.check(status==503 and 'document' not in data,'Недоступность центра даёт 503 без данных: '+app)
            time.sleep(7)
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
