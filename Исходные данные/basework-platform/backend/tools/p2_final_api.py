"""Последние поведенческие проверки: запрет администратора, простой, отдельные сессии и восстановление."""
import json
import secrets
import time
import uuid
from pathlib import Path


def main():
    import django
    django.setup()
    import psycopg
    from django.conf import settings
    from django.db import connection
    from django.test import Client
    from ownership.models import User
    from basework.models import Administrator
    from central.models import Profile,Assignment,Role
    from account_security import services as security
    from account_security.models import Authenticator,RecoveryCode
    from django.contrib.auth.hashers import make_password
    from basework.tests.test_user_admin import login,post as form_post
    from tools.p2_database import verify,RUN
    verify(connection,'mw_beta_migrator')
    suffix=uuid.uuid4().hex[:8];password=secrets.token_urlsafe(24)
    root_user=User.objects.create_user('p2-final-main-'+suffix,password)
    user=User.objects.create_user('p2-final-user-'+suffix,password)
    for u in (root_user,user):
        security.state_for(u);Profile.objects.create(user=u,display_name=u.username)
        security.event(u,'basework_personal_created')
        Assignment.objects.create(user=u,role=Role.objects.get(application_id='faq',code='reader'))
    factor=Authenticator.objects.create(user=root_user,confirmed=True,name='П2 финальная MFA')
    Administrator.objects.create(user=root_user)
    Assignment.objects.create(user=root_user,role=Role.objects.get(application_id='basework',code='main_admin'))
    recovery=secrets.token_urlsafe(24);RecoveryCode.objects.create(user=root_user,verifier=make_password(recovery))
    operator_password=connection.settings_dict['PASSWORD']
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection,'mw_beta_web');results=[]
    def check(ok,name):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL'})
        (RUN/'final-api.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    def session(client):
        with psycopg.connect(host='postgres',port=5432,dbname='mw_beta',user='mw_beta_migrator',password=operator_password) as db:
            return db.execute('SELECT id,last_seen FROM account_security_accountsession WHERE session_hash=%s',
                [security.digest(client.cookies[settings.SESSION_COOKIE_NAME].value)]).fetchone()
    root=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.10.1')
    check(login(root,root_user,password,factor).status_code==302,'Финальный главный вошёл по паролю и TOTP')
    factor.last_t=max(int(time.time()//30),factor.last_t+1)
    def post(path,p):
        return root.post('/api/v1/central/'+path,json.dumps(p),content_type='application/json',secure=True,
            HTTP_ORIGIN='https://testserver',HTTP_X_CSRFTOKEN=root.get('/auth/csrf',secure=True).json()['csrfToken'])
    before=session(root)
    root.get('/api/v1/central/state',secure=True);root.get('/api/v1/basework/bootstrap',secure=True)
    response=post('launch',{'app':'faq','origin':'https://faq.basework-p2.localhost:18820','attempt':secrets.token_urlsafe(32),
        'challenge':security.digest(secrets.token_urlsafe(32)),'channel':secrets.token_urlsafe(24),'contract':1})
    check(response.status_code==200 and session(root)[1]==before[1],'Фоновая панель, CSRF и продление допуска не продлевают бездействие')
    root.get('/auth/central/',secure=True)
    check(session(root)[1]>before[1],'Явное открытие панели учитывает активность')
    def change(op,p):
        rev=root.get('/api/v1/central/state',secure=True).json()['revision']
        return post('change',{'operation':op,'payload':p,'revision':rev})
    rule={'user':str(root_user.pk),'application':'faq','action':'read','effect':'deny','scope_type':'','scope_id':'','active':True}
    response=change('rule',rule);check(response.status_code==200,'Главному администратору установлен явный личный запрет')
    rule_id=response.json()['id']
    root=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.10.2')
    check(login(root,root_user,password,factor).status_code==302,'Вход главного после отзыва сессии')
    response=post('explain',{'user':str(root_user.pk),'application':'faq','action':'read','resource_type':'','resource_id':''})
    check(response.status_code==200 and not response.json()['allowed'] and response.json()['reason_code']=='personal_deny',
          'Главный статус не обходит личный запрет')
    check(change('rule',{**rule,'id':rule_id,'active':False}).status_code==200,'Снятие личного запрета — отдельная явная операция')
    first=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.10.3');second=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.10.4')
    check(login(first,user,password).status_code==302 and login(second,user,password).status_code==302,'Две независимые парольные сессии сотрудника')
    sid=session(second)[0]
    check(form_post(first,'/auth/security/sessions/'+str(sid)+'/revoke/',{}).status_code==200,'Выход одной выбранной сессии')
    check(second.get('/api/v1/basework/bootstrap',secure=True).status_code==401 and first.get('/api/v1/basework/bootstrap',secure=True).status_code==200,
        'Выбранная сессия закрыта, другая осталась действительной')
    third=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.10.5');check(login(third,user,password).status_code==302,'Дополнительная сессия до общего выхода')
    check(form_post(first,'/auth/security/logout-all/',{}).status_code==200,'Штатный общий выход')
    check(first.get('/api/v1/basework/bootstrap',secure=True).status_code==401 and third.get('/api/v1/basework/bootstrap',secure=True).status_code==401,
          'Общий выход закрывает все независимые сессии')
    recovering=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.10.6')
    response=form_post(recovering,'/auth/mfa/recovery/',{'username':root_user.username,'password':password,'code':recovery})
    check(response.status_code==302 and response['Location']=='/auth/mfa/setup/','Резервный код главного открывает только настройку MFA')
    check(recovering.get('/api/v1/central/state',secure=True).status_code==403 and recovering.get('/api/v1/basework/bootstrap',secure=True).status_code==403,
          'Восстановление главного не открывает административный или прикладной доступ')
    replay=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.10.7')
    response=form_post(replay,'/auth/mfa/recovery/',{'username':root_user.username,'password':password,'code':recovery})
    check(response.status_code==200 and 'Восстановление не разрешено' in response.content.decode(),'Резервный код одноразовый и в П2')
    print('Итог: '+str(len(results))+' заключительных API-проверок',flush=True)


if __name__=='__main__':main()
