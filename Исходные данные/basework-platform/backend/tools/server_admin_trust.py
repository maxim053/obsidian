"""Синтетическая приёмка панели без повторного MFA на доверенном устройстве."""
import copy
import json
import os
import secrets
import sys
import time
import uuid
from datetime import timedelta
from tools.server_network import HTTPS, Scenario, RUN, MARKER
from tools.server_trust_rights import remembered_login, password_login


def main(mode):
    import django
    django.setup()
    from django.db import connection, transaction
    from django.utils import timezone
    from ownership.models import User
    from central.models import Profile, Assignment, Role, AppAdministrator
    from basework.models import Administrator
    from account_security.models import AccountSession, Authenticator, TrustedDevice
    from account_security import services
    from tools.server_database import verify
    assert MARKER['deployment'] == 'stage' and mode in ('before','after')
    verify(connection, 'mw_beta_migrator')
    suffix = uuid.uuid4().hex[:8]
    entries = {}
    with transaction.atomic():
        for case in ('main','untrusted','expired','revoked','ordinary'):
            password = secrets.token_urlsafe(24)
            user = User.objects.create_user('admin-trust-'+suffix+'-'+case,password)
            services.state_for(user)
            Profile.objects.create(user=user,display_name='Синтетическая приёмка '+case)
            factor = Authenticator.objects.create(user=user,name='Синтетический фактор',confirmed=True)
            if case != 'ordinary':
                Administrator.objects.create(user=user)
                Assignment.objects.create(user=user,role=Role.objects.get(application_id='basework',code='main_admin'))
                for app in ('faq','rooms'):
                    AppAdministrator.objects.create(user=user,application_id=app,active=True)
            entries[case] = {'id':str(user.pk),'login':user.username,'password':password,'totp_key':factor.key}
    fixture = RUN/('admin-trust-'+suffix+'-fixture.json')
    def save_fixture():
        with os.fdopen(os.open(fixture,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600),'w') as f:
            json.dump(entries,f)
    save_fixture()
    s = Scenario('admin-trust-'+mode)
    root = remembered_login(entries['main'])
    def record(case):
        return AccountSession.objects.filter(user_id=entries[case]['id'],revoked_at__isnull=True).latest('created_at')
    def age(case):
        # Только синтетический маркер подтверждения; срок сессии и серверные часы не меняются.
        old = timezone.now()-timedelta(minutes=6)
        AccountSession.objects.filter(pk=record(case).pk).update(password_confirmed_at=old,factor_confirmed_at=old)
    if mode == 'after':
        s.check(record('main').trusted_device_id is not None,'Первый вход сразу связан с доверием устройства')
        age('main')
        status,_ = root.change('profile',{'user':entries['main']['id'],'name':'Синтетический администратор'})
        s.check(status==200,'Через шесть минут после первого MFA панель не требует новый код',http=status)
    root.request('/api/v1/basework/logout',empty=True,headers={'X-CSRFToken':root.csrf()})
    password_login(root,entries['main'])
    s.check(root.request('/api/v1/basework/bootstrap')[0]==200,'Повторный вход только по паролю')
    s.check(record('main').factor_confirmed_at is None,'Повторный MFA не имитировался')
    age('main')
    cookie = next(copy.copy(c) for c in root.cookies if c.name.endswith('_trusted'))
    employee = {'login':'staff-'+suffix,'password':secrets.token_urlsafe(24)}
    status,result = root.change('user',{'username':employee['login'],'name':'Новый синтетический сотрудник'})
    s.check(status==200,'Доверенный администратор создаёт сотрудника без повторного MFA',http=status,
            error=result.get('error') if isinstance(result,dict) else None)
    employee['id']=result['user']
    entries['employee']=employee
    save_fixture()
    state=root.state()
    for app in state['applications']:
        for action in app['manifest']['actions']:
            status,decision=root.post('/api/v1/central/explain',{'user':entries['main']['id'],
                'application':app['id'],'action':action,'resource_type':'','resource_id':''})
            s.check(status==200 and decision['allowed'],'Полное право администратора: '+app['id']+'/'+action)
    assignments={}
    for app in ('faq','rooms'):
        role=next(r['id'] for r in state['roles'] if r['application_id']==app and r['code']=='editor')
        body={'application':app,'role':role,'user':employee['id'],'group':None,'active':True,'scope_type':'','scope_id':''}
        status,result=root.change('assignment',body)
        s.check(status==200,'Выдача доступа без MFA: '+app)
        assignments[app]={**body,'id':result['id']}
    status,result=root.change('invitation',{'user':employee['id']})
    s.check(status==200 and result['expires_in']==86400,'Одноразовый код выдан без повторного MFA')
    code=result['code']
    guest=HTTPS()
    def accept(password):
        return guest.request('/auth/basework/access',{'username':employee['login'],'code':code,
            'new_password1':password,'new_password2':password,'csrfmiddlewaretoken':guest.csrf()},form=True)
    s.check(accept('A8x!q')[0]==400,'Минимум шесть символов сохранён')
    status,page=accept(employee['password'])
    s.check(status==200 and 'Пароль установлен' in page,'Сотрудник самостоятельно установил пароль')
    s.check(accept(employee['password'])[0]==400,'Повтор одноразового кода запрещён')
    client=HTTPS()
    client.login(employee)
    s.check(client.request('/api/v1/central/state')[0]==403,'Сотрудник не получил управление правами')
    grants={}
    for app in ('faq','rooms'):
        server,grant,_=s.launch(client,app)
        path='/api/faq/read' if app=='faq' else '/api/booking/read'
        status,data=server.request(path,{},token=grant['token'])
        s.check(status==200 and grant['user']['id']==employee['id'],'Один вход сотрудника и сохранённый UUID: '+app)
        grants[app]=(server,grant,path)
    status,_=root.change('assignment',{**assignments['faq'],'active':False})
    committed=time.time()
    s.check(status==200,'Снятие права без повторного MFA')
    for app,(server,grant,path) in grants.items():
        status,_=server.request(path,{},token=grant['token'])
        elapsed=1000*(time.time()-committed)
        s.check(status in (401,403) and elapsed<=60000,'Старый доступ сотрудника отозван: '+app,elapsed_ms=round(elapsed,2))
    status,_=root.change('assignment',assignments['faq'])
    s.check(status==200,'Возврат роли без повторного MFA')
    for app,(server,grant,path) in grants.items():
        s.check(server.request(path,{},token=grant['token'])[0] in (401,403),'Старый допуск не ожил: '+app)
    actual=next(c for c in root.cookies if c.name==cookie.name)
    s.check(actual.value==cookie.value and actual.expires==cookie.expires,'Доверие не заменено и срок не продлён')
    untrusted=HTTPS()
    untrusted.login(entries['untrusted'])
    age('untrusted')
    status,result=untrusted.change('profile',{'user':employee['id'],'name':'Не должно измениться'})
    s.check(status==403 and result.get('error')=='central_confirmation_required','Без доверия просроченное подтверждение не принимается')
    for case in ('expired','revoked'):
        other=remembered_login(entries[case])
        age(case)
        query=TrustedDevice.objects.filter(user_id=entries[case]['id'])
        if case=='expired':
            other.request('/api/v1/basework/logout',empty=True,headers={'X-CSRFToken':other.csrf()})
            original=query.latest('created_at')
            expired_raw=secrets.token_urlsafe(32)
            TrustedDevice.objects.create(user_id=original.user_id,authenticator_id=original.authenticator_id,
                token_hash=services.digest(expired_raw),credential_hash=original.credential_hash,version=original.version,
                created_at=timezone.now()-timedelta(days=31),expires_at=timezone.now()-timedelta(days=1))
            expired_cookie=next(copy.copy(c) for c in other.cookies if c.name.endswith('_trusted'))
            expired_cookie.value=expired_raw
            other.cookies.set_cookie(expired_cookie)
            password_login(other,entries[case])
        else:
            query.update(revoked_at=timezone.now())
        status,_=other.post('/api/v1/central/change',{'operation':'profile','payload':{'user':employee['id'],'name':'Не должно измениться'},'revision':root.state()['revision']})
        s.check(status in (401,403),'Недействительное доверие не даёт менять права: '+case)
    ordinary=remembered_login(entries['ordinary'])
    status,_=ordinary.post('/api/v1/central/change',{'operation':'main_admin','payload':{'user':entries['ordinary']['id'],'active':True},'revision':root.state()['revision']})
    s.check(status==403,'Доверенное устройство не превращает сотрудника в администратора')
    status,_=root.request('/api/v1/central/change',{'operation':'profile','payload':{'user':employee['id'],'name':'Не должно измениться'},'revision':root.state()['revision']})
    s.check(status==403,'Доверие не обходит CSRF')
    for case in ('untrusted','expired','revoked','ordinary','employee'):
        status,_=root.change('block',{'user':entries[case]['id'],'active':False})
        s.check(status==200,'Синтетический аккаунт отключён: '+case)
    status,_=root.change('main_admin',{'user':entries['main']['id'],'active':False})
    s.check(status==200 and root.request('/api/v1/central/state')[0] in (401,403),'Снятие главной роли отзывает доверенную административную сессию')
    password_login(root,entries['main'])
    status,state_after=root.request('/api/v1/central/state')
    s.check(status==200 and not state_after['main'],'Повторный парольный вход не возвращает снятую главную роль')
    with transaction.atomic(),connection.cursor() as cursor:
        User.objects.filter(pk=entries['main']['id']).update(is_active=False)
        cursor.execute('SELECT central_revoke(%s)',[entries['main']['id']])
    print('EVIDENCE='+str(s.path))


if __name__=='__main__':
    main(sys.argv[1])
