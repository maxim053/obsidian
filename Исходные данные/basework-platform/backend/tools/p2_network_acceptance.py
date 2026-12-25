"""Негативные сценарии v1, реальные серверы и измеренный отзыв при длительных операциях."""
import json
import secrets
import sys
import sqlite3
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from p2_network import Scenario, HTTPS, PORTS, ISSUER, RUN, ROOT


def main():
    s=Scenario('network-acceptance')
    root=s.login('reserve')
    roles={(r['application_id'],r['code']):r['id'] for r in root.state()['roles']}

    def changed(op,p):
        status,value=root.change(op,p)
        s.check(status==200,'Изменение '+op,status_code=status)
        return value

    def new_user(label,group=False):
        login='p2-net-'+uuid.uuid4().hex[:12]
        value=changed('user',{'username':login,'name':'П2 '+label})
        user=value['user'];assignments={};groups={}
        if group:
            g=changed('group',{'name':'П2 '+login,'members':[user],'active':True})
            groups={'id':g['id'],'name':'П2 '+login,'members':[user],'active':True}
        for app in PORTS:
            p={'application':app,'role':roles[app,'editor'],'user':None if group else user,
               'group':groups['id'] if group else None,'scope_type':'','scope_id':'','active':True}
            assignments[app]={**p,'id':changed('assignment',p)['id']}
        code=changed('invitation',{'user':user})['code']
        password='Aq'+secrets.token_hex(3)
        client=HTTPS()
        status,page=client.request('/auth/basework/access',{'username':login,'code':code,
            'new_password1':password,'new_password2':password,'csrfmiddlewaretoken':client.csrf()},form=True)
        s.check(status==200 and 'Пароль установлен' in page,'Самостоятельная установка пароля через HTTPS')
        entry={'id':user,'login':login,'password':password}
        client.login(entry)
        return client,entry,assignments,groups

    if '--resume' not in sys.argv:
        client,entry,assignments,_=new_user('контракты')
        for field,bad in [('origin','https://other.localhost:18820'),('aud','rooms'),('channel',secrets.token_urlsafe(24)),
                          ('attempt',secrets.token_urlsafe(32)),('verifier',secrets.token_urlsafe(32)),('contract',2),
                          ('iss','https://other.localhost:18812')]:
            p=s.direct_launch(client)
            status,_=s.internal('faq','redeem',{**p,field:bad})
            s.check(status in (400,403),'Подмена '+field+' отвергнута',status_code=status)
            s.check(s.internal('faq','redeem',p)[0]==200,'Неудачная подмена не подменяет корректный обмен: '+field)
        p=s.direct_launch(client)
        s.check(s.internal('rooms','redeem',p)[0]==403,'Ключ Rooms не погашает код FAQ')
        s.check(s.internal('faq','redeem',p,credential=s.fixture['applications']['rooms'])[0]==403,'Ключ Rooms с заголовком FAQ отвергнут')
        s.check(s.internal('faq','redeem',{**p,'sub':entry['id']})[0]==400,'Браузер не назначает UUID в обмене')
        s.check(s.internal('faq','redeem',p,headers={'Origin':ISSUER})[0]==403,'Служебный метод не принимает браузерный Origin')
        s.check(s.internal('faq','redeem',p,headers={'Cookie':'basework_p2_session=fake'})[0]==403,'Центральная cookie не заменяет служебный протокол')
        status,grant=s.internal('faq','redeem',p)
        s.check(status==200,'Явный issuer/audience и текущая центральная сессия подтверждены')
        permission={'sid':grant['sid'],'sub':grant['sub'],'assignment_revision':grant['assignment_revision'],
                    'session_generation':grant['session_generation'],'action':'read','resource_type':'','resource_id':'',
                    'contract':1,'aud':'faq','iss':ISSUER}
        for field,bad in [('sub',str(uuid.uuid4())),('assignment_revision',grant['assignment_revision']+1),
                          ('session_generation',grant['session_generation']+1),('aud','rooms'),('contract',2)]:
            s.check(s.internal('faq','authorize',{**permission,field:bad})[0]==(400 if field=='contract' else 403),'Подмена допуска: '+field)
        s.check(s.internal('faq','authorize',{**permission,'action':'undefined.action'})[0]==403,'Неизвестное действие закрыто')
        expired=s.direct_launch(client)
        time.sleep(21)
        s.check(s.internal('faq','redeem',expired)[0]==403,'Истёкший одноразовый код отвергнут')

        identities={};records={}
        for app in PORTS:
            with ThreadPoolExecutor(max_workers=4) as pool:
                opened=list(pool.map(lambda _:s.launch(client,app),range(4)))
            ids={item[1]['internalId'] for item in opened}
            s.check(len(ids)==1,'Четыре одновременных открытия дают одну личность: '+app)
            server,value,_=opened[0];identities[app]=value['internalId']
            status,record=server.request('/api/p2/write',{'text':'Авторство П2','record_id':None,'delay_ms':0},
                headers={'Origin':f'https://{app}.basework-p2.localhost:{PORTS[app]}'},token=value['token'])
            s.check(status==200 and record['owner_id']==identities[app],'Владелец записи взят из внутренней личности: '+app)
            records[app]=record['id']
        changed('profile',{'user':entry['id'],'name':'П2 новое отображаемое имя'})
        for app in PORTS:
            server,value,_=s.launch(client,app)
            status,result=server.request('/api/p2/read',token=value['token'])
            s.check(status==200 and result['identity']['internal_id']==identities[app]
                and result['identity']['name']=='П2 новое отображаемое имя'
                and next(r['owner_id'] for r in result['records'] if r['id']==records[app])==identities[app],
                'Изменение имени сохраняет ID и авторство: '+app)
            status,_=server.request('/api/p2/write',{'text':'Подмена','record_id':None,'delay_ms':0,'owner_id':identities[app]},
                headers={'Origin':f'https://{app}.basework-p2.localhost:{PORTS[app]}'},token=value['token'])
            s.check(status==400,'Владелец из браузера не принимается: '+app)
        other,other_entry,_,_=new_user('другое авторство')
        server,value,_=s.launch(other,'rooms')
        status,_=server.request('/api/p2/write',{'text':'Чужая запись','record_id':records['rooms'],'delay_ms':0},
            headers={'Origin':'https://rooms.basework-p2.localhost:18830'},token=value['token'])
        s.check(status==403,'update_own не позволяет менять чужую запись')

    causes=('logout_all','password','invitation') if '--resume' in sys.argv else ('assignment','group','deny','block','application','logout','logout_all','password','invitation')
    for cause in causes:
        client,entry,assignments,group=new_user('отзыв '+cause,group=cause=='group')
        opened={app:s.launch(client,app) for app in PORTS}
        pending=[]
        with ThreadPoolExecutor(max_workers=4) as pool:
            for app,(server,value,_) in opened.items():
                headers={'Origin':f'https://{app}.basework-p2.localhost:{PORTS[app]}'}
                pending.append((app,'read',pool.submit(server.request,'/api/p2/read',{'delay_ms':5000},headers=headers,token=value['token'])))
                pending.append((app,'write',pool.submit(server.request,'/api/p2/write',{'text':'Не фиксировать '+entry['id'],
                    'record_id':None,'delay_ms':5000},headers=headers,token=value['token'])))
            time.sleep(.7)
            start=time.monotonic()
            restore=[]
            if cause=='assignment':
                for app in PORTS:changed('assignment',{**assignments[app],'active':False})
            elif cause=='group':changed('group',{**group,'members':[]})
            elif cause=='deny':
                for app in PORTS:
                    rule={'application':app,'user':entry['id'],'action':'read','effect':'deny','scope_type':'','scope_id':'','active':True}
                    restore.append(('rule',{**rule,'id':changed('rule',rule)['id'],'active':False}))
            elif cause=='block':
                changed('block',{'user':entry['id'],'active':False});restore=[('block',{'user':entry['id'],'active':True})]
            elif cause=='application':
                for app in PORTS:
                    rev=next(a['revision'] for a in root.state()['applications'] if a['id']==app)
                    changed('application',{'application':app,'enabled':False,'registration_revision':rev})
                    restore.append(('application',{'application':app,'enabled':True,'registration_revision':rev+1}))
            elif cause=='logout':s.check(client.request('/api/v1/basework/logout',headers={'X-CSRFToken':client.csrf()},empty=True)[0]==200,'Выход одной сессии')
            elif cause=='logout_all':s.check(client.request('/api/v1/basework/logout-all',headers={'X-CSRFToken':client.csrf()},empty=True)[0]==200,'Выход всех сессий')
            elif cause=='invitation':changed('invitation',{'user':entry['id']})
            else:
                status,page=client.request('/auth/security/password/',{'old_password':entry['password'],
                    'new_password1':'Rb'+secrets.token_hex(6),'new_password2':'invalid','csrfmiddlewaretoken':client.csrf()},form=True)
                new_password='Rb'+secrets.token_hex(6)
                status,page=client.request('/auth/security/password/',{'old_password':entry['password'],
                    'new_password1':new_password,'new_password2':new_password,'csrfmiddlewaretoken':client.csrf()},form=True)
                s.check(status==200,'Смена пароля через HTTPS')
            for app,(server,value,_) in opened.items():
                status,_=server.request('/api/p2/read',token=value['token'])
                elapsed=round((time.monotonic()-start)*1000,2)
                s.check(status in (401,403) and elapsed<60000,'Прямой отзыв '+cause+': '+app,elapsed_ms=elapsed,status_code=status)
            for app,operation,future in pending:
                status,data=future.result()
                s.check(status in (401,403),'Отзыв во время длительного '+operation+' '+cause+': '+app,status_code=status)
        for op,payload in restore:changed(op,payload)
        for app,(server,value,_) in opened.items():
            s.check(server.request('/api/p2/read',token=value['token'])[0] in (401,403),'Прежний допуск не оживает '+cause+': '+app)
            path=ROOT.parent/('basework-faq/runtime/p2/identity.sqlite3' if app=='faq' else 'basework-rooms/runtime/p2/data/rooms.sqlite3')
            if path.exists():
                with sqlite3.connect('file:'+str(path)+'?mode=ro',uri=True) as db:
                    count=db.execute('SELECT count(*) FROM central_probe_records WHERE text=?',('Не фиксировать '+entry['id'],)).fetchone()[0]
                s.check(count==0,'Отозванная длительная запись отсутствует в SQLite '+cause+': '+app)
    print('Итог: '+str(len(s.results))+' сетевых проверок',flush=True)


if __name__=='__main__':main()
