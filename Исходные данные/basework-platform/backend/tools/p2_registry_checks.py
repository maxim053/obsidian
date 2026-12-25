"""Приёмка активации после адресного исправления SQL-переменной."""
import json
import uuid
from pathlib import Path


def main():
    import django
    django.setup()
    from django.db import connection
    from django.test import Client
    from ownership.models import User
    from account_security.models import Authenticator
    from central.models import PreparedManifest
    from basework.tests.test_user_admin import login
    from tools.p2_database import verify,RUN
    verify(connection,'mw_beta_migrator')
    f=json.loads((RUN/'synthetic-fixture.json').read_text())
    root_user=User.objects.get(pk=f['users']['main']['id']);device=Authenticator.objects.get(pk=f['users']['main']['factor_id'])
    app_user=User.objects.get(pk=f['users']['faq-admin']['id'])
    target=User.objects.filter(username__startswith='p2-edge-scope-').order_by('-created_at').first()
    prepared=PreparedManifest.objects.filter(application_id='faq',manifest__ui_release='1.1.0').first()
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    results=[]
    def check(ok,name):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL'})
        (RUN/'registry-checks.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    root=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.9.1')
    check(login(root,root_user,f['users']['main']['password'],device).status_code==302,'Главный администратор с MFA')
    def state():return root.get('/api/v1/central/state',secure=True).json()
    def post(client,path,p):
        return client.post('/api/v1/central/'+path,json.dumps(p),content_type='application/json',secure=True,
            HTTP_ORIGIN='https://testserver',HTTP_X_CSRFTOKEN=client.get('/auth/csrf',secure=True).json()['csrfToken'])
    def change(op,p,client=root):return post(client,'change',{'operation':op,'payload':p,'revision':state()['revision']})
    app=next(a for a in state()['applications'] if a['id']=='faq')
    payload={'application':'faq','prepared':str(prepared.pk),'digest':prepared.digest,'registration_revision':app['revision'],'enabled':True}
    check(change('activate',payload).status_code==200,'Подготовленный манифест активирован главным')
    check(change('activate',payload).status_code==409,'Устаревшая регистрация не перезаписывает новую')
    check(all('future.test' not in r['actions'] for r in state()['roles'] if r['application_id']=='faq'),'Новое действие не добавилось ни одной старой роли')
    decision=post(root,'explain',{'user':str(target.pk),'application':'faq','action':'future.test','resource_type':'','resource_id':''}).json()
    check(not decision['allowed'] and decision['reason_code']=='no_assignment','Известное новое действие без назначения закрыто')
    group=change('group',{'name':'П2 самоназначение '+uuid.uuid4().hex[:8],'members':[str(app_user.pk)],'active':True}).json()['id']
    client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.9.2')
    check(login(client,app_user,f['users']['faq-admin']['password']).status_code==302,'Администратор приложения входит без обязательной MFA')
    role=next(r['id'] for r in state()['roles'] if r['application_id']=='faq' and r['code']=='reader')
    check(change('assignment',{'application':'faq','role':role,'user':None,'group':group,
        'scope_type':'','scope_id':'','active':True},client).status_code==403,'Самоназначение через свою группу запрещено')
    print('Итог: '+str(len(results))+' проверок реестра',flush=True)


if __name__=='__main__':main()
