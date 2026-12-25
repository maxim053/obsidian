"""Отзыв самого определения роли, включая уже выполняющиеся операции."""
import json
import secrets
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from p2_network import Scenario,RUN,ROOT,PORTS,HTTPS


def main():
    s=Scenario('role-revoke');root=s.login('main')
    entry=json.loads((RUN/'browser-scenarios.json').read_text(encoding='utf-8'))['users']['assignment']
    roles={}
    for app in PORTS:
        source=next(r for r in root.state()['roles'] if r['application_id']==app and r['code']=='editor')
        payload={'application':app,'code':'revoke_'+secrets.token_hex(4),'name':'П2 отзыв определения роли',
                 'actions':source['actions'],'active':True}
        status,value=root.change('role',payload);s.check(status==200,'Отдельная роль для проверки: '+app)
        roles[app]={**payload,'id':value['id']}
        status,_=root.change('assignment',{'application':app,'role':value['id'],'user':entry['id'],'group':None,
                                           'scope_type':'','scope_id':'','active':True})
        s.check(status==200,'Явное назначение роли: '+app)
    client=HTTPS();client.login(entry);opened={app:s.launch(client,app) for app in PORTS}
    label='Не фиксировать удалённую роль '+secrets.token_hex(8)
    with ThreadPoolExecutor(max_workers=4) as pool:
        pending=[]
        for app,(server,value,_) in opened.items():
            headers={'Origin':f'https://{app}.basework-p2.localhost:{PORTS[app]}'}
            for operation,payload in [('read',{'delay_ms':5000}),('write',{'text':label,'record_id':None,'delay_ms':5000})]:
                pending.append((app,operation,pool.submit(server.request,'/api/p2/'+operation,payload,headers=headers,token=value['token'])))
        time.sleep(.7);start=time.monotonic()
        for app,role in roles.items():
            s.check(root.change('role',{**role,'active':False})[0]==200,'Определение роли деактивировано: '+app)
        for app,(server,value,_) in opened.items():
            status,_=server.request('/api/p2/read',token=value['token']);elapsed=round((time.monotonic()-start)*1000,2)
            s.check(status in (401,403) and elapsed<60000,'Прямой отзыв определения роли: '+app,elapsed_ms=elapsed)
        for app,operation,future in pending:
            s.check(future.result()[0] in (401,403),'Длительная операция закрыта после удаления роли: '+app+' '+operation)
    for app,(server,value,_) in opened.items():
        s.check(root.change('role',roles[app])[0]==200,'Роль включена повторно: '+app)
        s.check(server.request('/api/p2/read',token=value['token'])[0] in (401,403),'Старый допуск не оживает: '+app)
        path=ROOT.parent/('basework-faq/runtime/p2/identity.sqlite3' if app=='faq' else 'basework-rooms/runtime/p2/data/rooms.sqlite3')
        with sqlite3.connect('file:'+str(path)+'?mode=ro',uri=True) as database:
            s.check(database.execute('SELECT count(*) FROM central_probe_records WHERE text=?',(label,)).fetchone()[0]==0,
                    'Запись после удаления роли отсутствует: '+app)


if __name__=='__main__':main()
