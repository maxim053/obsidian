"""Границы MFA, приглашений, областей и подготовленного реестра под runtime LOGIN."""
import copy
import json
import secrets
import time
import uuid
from datetime import timedelta
from pathlib import Path


def main():
    import django
    django.setup()
    from django.db import connection,transaction,DatabaseError
    from django.test import Client
    from django.utils import timezone
    from ownership.models import User
    from account_security import services as security
    from account_security.models import Authenticator,RecoveryCode
    from django.contrib.auth.hashers import make_password
    from central.models import Profile,Invitation,Application,Assignment,Role
    from central.registry import prepare,validate
    from basework.tests.test_user_admin import login,post as form_post
    from tools.p2_database import verify,RUN
    verify(connection,'mw_beta_migrator')
    fixture=json.loads((RUN/'synthetic-fixture.json').read_text())
    main_user=User.objects.get(pk=fixture['users']['main']['id'])
    main_device=Authenticator.objects.get(pk=fixture['users']['main']['factor_id'])
    appadmin=User.objects.get(pk=fixture['users']['faq-admin']['id'])
    suffix=uuid.uuid4().hex[:8];created={}
    for key in ('expired','rate','promote','recover','scope'):
        password=secrets.token_urlsafe(20);user=User.objects.create_user('p2-edge-'+key+'-'+suffix,password)
        security.state_for(user);security.event(user,'basework_personal_created')
        Profile.objects.create(user=user,display_name='П2 '+key+' '+suffix)
        device=Authenticator.objects.create(user=user,confirmed=True,name='П2 добровольная MFA') if key in ('promote','recover') else None
        code=secrets.token_urlsafe(32)
        if key=='expired':Invitation.objects.create(user=user,code_hash=security.digest(code),expires_at=timezone.now()-timedelta(seconds=1))
        created[key]=(user,password,device,code)
    manifest=copy.deepcopy(Application.objects.get(pk='faq').manifest)
    invalid=[]
    for field,value in [('ui_origin','https://*.localhost:18820'),('backend_origin','http://127.0.0.1:18820'),
                        ('ui_origin','https://faq.basework-p2.localhost:18820/path'),('contract_major',2)]:
        try:validate({**manifest,field:value});invalid.append(False)
        except ValueError:invalid.append(True)
    future_action='future.'+suffix
    manifest['actions'].append(future_action);manifest['delegable_actions'].append(future_action)
    manifest['ui_release']='1.1.0'
    for role in manifest['roles']:role['actions'].append(future_action)
    prepared=prepare(manifest)
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection,'mw_beta_web')
    results=[]
    def check(ok,name,**details):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL',**details})
        (RUN/('access-edges-'+suffix+'.json')).write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    check(all(invalid),'Wildcard, произвольный путь, HTTP и несовместимый контракт не подготовлены')
    root=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.1')
    check(login(root,main_user,fixture['users']['main']['password'],main_device).status_code==302,'Главный вошёл с MFA')
    def state():return root.get('/api/v1/central/state',secure=True).json()
    def post(client,route,p):
        token=client.get('/auth/csrf',secure=True).json()['csrfToken']
        return client.post('/api/v1/central/'+route,json.dumps(p),content_type='application/json',secure=True,
            HTTP_ORIGIN='https://testserver',HTTP_X_CSRFTOKEN=token)
    def change(op,p,client=root):return post(client,'change',{'operation':op,'payload':p,'revision':state()['revision']})
    def explain(user,action,rt='',rid=''):
        return post(root,'explain',{'user':str(user.pk),'application':'faq','action':action,'resource_type':rt,'resource_id':rid}).json()
    def accept(client,user,code,password):
        token=client.get('/auth/csrf',secure=True).json()['csrfToken']
        return client.post('/auth/basework/access',{'username':user.username,'code':code,'new_password1':password,
            'new_password2':password,'csrfmiddlewaretoken':token},secure=True,HTTP_ORIGIN='https://testserver')
    user,password,_,code=created['expired'];client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.2')
    check(accept(client,user,code,'Zr7uT9').status_code==400,'Истёкшее приглашение не принимает пароль')
    user,_,_,_=created['rate'];client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.3')
    statuses=[accept(client,user,secrets.token_urlsafe(32),'Zr7uT9').status_code for _ in range(6)]
    check(statuses==[400]*5+[429],'Перебор кода ограничен сервером',statuses=statuses)
    user,password,device,_=created['promote'];client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.4')
    check(login(client,user,password,device).status_code==302,'Добровольная MFA обычного сотрудника')
    device.last_t=max(int(time.time()//30),device.last_t+1)
    check(change('main_admin',{'user':str(user.pk),'active':True}).status_code==200,'Полномочия главного выданы только с подключённой MFA')
    check(client.get('/api/v1/central/state',secure=True).status_code==403,'Предыдущая сессия закрыта при повышении')
    new=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.5')
    new.get('/auth/basework/login',secure=True)
    response=form_post(new,'/auth/basework/login',{'base_work_login-current_step':'auth','auth-username':user.username,'auth-password':password})
    check(response.status_code==200 and b'token-otp_token' in response.content,'Пароль после повышения ещё не даёт вход главного')
    check(new.get('/api/v1/central/state',secure=True).status_code==403,'Нет окна административного доступа до MFA')
    fresh=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.6')
    check(login(fresh,user,password,device).status_code==302 and fresh.get('/api/v1/central/state',secure=True).status_code==200,'Полный вход главного только после TOTP')
    device.last_t=max(int(time.time()//30),device.last_t+1)
    check(change('main_admin',{'user':str(user.pk),'active':False}).status_code==200,'Главная роль снята явно')
    new=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.7');new.get('/auth/basework/login',secure=True)
    response=form_post(new,'/auth/basework/login',{'base_work_login-current_step':'auth','auth-username':user.username,'auth-password':password})
    check(response.status_code==200 and b'token-otp_token' in response.content,'Снятие роли не выключило добровольную MFA')
    user,password,device,_=created['recover'];old=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.8')
    check(login(old,user,password,device).status_code==302,'Исходная сессия сотрудника с MFA')
    code=change('invitation',{'user':str(user.pk)}).json()['code']
    check(old.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'Восстановление сотрудника завершает старые сессии')
    new=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.9')
    check(accept(new,user,code,'Ad7kY').status_code==400,'Пароль короче шести отклонён')
    check(accept(new,user,code,'Ad7kY2').status_code==200,'Восстановление допускает шесть символов')
    new.get('/auth/basework/login',secure=True)
    response=form_post(new,'/auth/basework/login',{'base_work_login-current_step':'auth','auth-username':user.username,'auth-password':'Ad7kY2'})
    check(response.status_code==200 and b'token-otp_token' in response.content,'Восстановление пароля не отменило добровольную MFA')
    user,_,_,_=created['scope'];role=next(r['id'] for r in state()['roles'] if r['application_id']=='faq' and r['code']=='reader')
    check(change('rule',{'application':'faq','user':str(user.pk),'action':'open','effect':'allow','scope_type':'','scope_id':'','active':True}).status_code==200,'Открытие выдано явно')
    check(change('assignment',{'application':'faq','role':role,'user':str(user.pk),'group':None,'scope_type':'document','scope_id':'faq','active':True}).status_code==200,'Назначение ограничено ресурсом')
    check(explain(user,'read','document','faq')['allowed'] and not explain(user,'read','document','other')['allowed'],'Область не расширяется на другой ресурс')
    current=next(a for a in state()['applications'] if a['id']=='faq')
    payload={'application':'faq','prepared':str(prepared.pk),'digest':prepared.digest,'registration_revision':current['revision'],'enabled':True}
    check(change('activate',{**payload,'origin':'https://arbitrary.invalid'}).status_code==400,'URL из формы не становится реестром доверия')
    check(change('activate',{**payload,'digest':'0'*64}).status_code==400,'Подменённый digest не активируется')
    check(change('activate',payload).status_code==200,'Подготовленный манифест активирован главным')
    check(change('activate',payload).status_code==409,'Устаревшая регистрация не перезаписывает новую')
    check(all(future_action not in r['actions'] for r in state()['roles'] if r['application_id']=='faq'),'Новое действие не добавилось ни одной старой роли')
    check(not explain(user,future_action)['allowed'],'Известное новое действие без явного назначения закрыто')
    app=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.10')
    check(login(app,appadmin,fixture['users']['faq-admin']['password']).status_code==302,'Администратор приложения работает по паролю')
    group=change('group',{'name':'П2 самоназначение '+suffix,'members':[str(appadmin.pk)],'active':True}).json()['id']
    # Новое членство завершило старую сессию; повторный вход обязателен.
    app=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.8.11')
    check(login(app,appadmin,fixture['users']['faq-admin']['password']).status_code==302,'Вход прикладного администратора после изменения группы')
    response=change('assignment',{'application':'faq','role':role,'user':None,'group':group,'scope_type':'','scope_id':'','active':True},app)
    check(response.status_code==403,'Самоназначение через глобальную группу также запрещено')
    print('Итог: '+str(len(results))+' пограничных проверок',flush=True)


if __name__=='__main__':main()
