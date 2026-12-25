"""Ротация реальных служебных удостоверений и ограниченное окно совместимости."""
import json
import secrets
import shutil
import time
from p2_network import Scenario, HTTPS, ROOT, RUN, PORTS


def main():
    s=Scenario('key-rotation');root=s.login('main');employee=s.login('employee')
    def persist(app,key):
        project=ROOT.parent/('basework-faq' if app=='faq' else 'basework-rooms')
        path=project/'runtime/p2/trust.json'
        backup=project/'runtime/p2/key-history';backup.mkdir(exist_ok=True)
        shutil.copy2(path,backup/(str(time.time_ns())+'.json'))
        value=json.loads(path.read_text(encoding='utf-8'));value.update(key)
        temporary=path.with_suffix('.new.json');temporary.write_text(json.dumps(value,indent=2),encoding='utf-8');temporary.replace(path)
        fixture_path=RUN/'synthetic-fixture.json'
        archive=RUN/'key-history';archive.mkdir(exist_ok=True)
        shutil.copy2(fixture_path,archive/(str(time.time_ns())+'.json'))
        fixture=json.loads(fixture_path.read_text());fixture['applications'][app].update(key)
        fixture_path.write_text(json.dumps(fixture,ensure_ascii=False,indent=2),encoding='utf-8')
        s.fixture=fixture
    for app in PORTS:
        old=dict(s.fixture['applications'][app])
        server,old_session,_=s.launch(employee,app)
        status,value=root.change('credential_rotate',{'application':app,'overlap_seconds':5})
        s.check(status==200,'Ротация '+app+' с окном 5 секунд')
        key={k:value[k] for k in ('credential_id','service_key')}
        payload=s.direct_launch(employee,app)
        s.check(s.internal(app,'redeem',payload,credential=old)[0]==200,'Прежний ключ действует внутри окна: '+app)
        persist(app,key)
        server,new_session,_=s.launch(employee,app)
        s.check(server.request('/api/p2/read',token=new_session['token'])[0]==200,'Backend использует новое собственное удостоверение: '+app)
        s.check(server.request('/api/p2/read',token=old_session['token'])[0]==200,'Ранее выданный допуск действует только внутри окна: '+app)
        time.sleep(6)
        payload=s.direct_launch(employee,app)
        s.check(s.internal(app,'redeem',payload,credential=old)[0]==403,'Прежний ключ отклонён после окна: '+app)
        s.check(server.request('/api/p2/read',token=old_session['token'])[0]==403,'Допуск старого ключа больше не действует: '+app)
        s.check(server.request('/api/p2/read',token=new_session['token'])[0]==200,'Новый ключ не пострадал от завершения окна: '+app)
        start=time.monotonic()
        s.check(root.change('credential_revoke',{'application':app,'id':key['credential_id']})[0]==200,'Аварийный отзыв удостоверения: '+app)
        status,_=server.request('/api/p2/read',token=new_session['token'])
        elapsed=round((time.monotonic()-start)*1000,2)
        s.check(status==403 and elapsed<60000,'Измерен аварийный отзыв допуска: '+app,elapsed_ms=elapsed)
        status,replacement=root.change('credential_rotate',{'application':app,'overlap_seconds':0})
        s.check(status==200,'Новое удостоверение после аварийного отзыва: '+app)
        persist(app,{k:replacement[k] for k in ('credential_id','service_key')})
        s.check(server.request('/api/p2/read',token=new_session['token'])[0]==401,'Старый допуск не ожил после замены ключа: '+app)
        server,fresh,_=s.launch(employee,app)
        s.check(server.request('/api/p2/read',token=fresh['token'])[0]==200,'Новый обмен после восстановления служебного доверия: '+app)
    status,_=root.change('credential_rotate',{'application':'faq','overlap_seconds':301})
    s.check(status==400,'Окно совместимости больше 300 секунд запрещено')
    print('Итог: '+str(len(s.results))+' проверок ротации',flush=True)


if __name__=='__main__':main()
