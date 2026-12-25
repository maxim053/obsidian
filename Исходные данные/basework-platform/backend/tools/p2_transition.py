"""Репетиция П1→П2 исключительно в новом отмеченном хранилище upgrade."""
import hashlib
import json
import os
import secrets
import sys
from datetime import timedelta
from pathlib import Path


def main():
    phase=sys.argv[1]
    if phase=='before':os.environ['BASEWORK_P2_PHASE']='p1'
    import django
    django.setup()
    from django.conf import settings
    from django.db import connection,transaction
    from django.utils import timezone
    from django.test import Client
    from ownership.models import User
    from account_security import services as security
    from account_security.models import (Authenticator,AccountSession,AccountSecurity,RecoveryCode,
        RecoveryPermit,LoginChallenge,SecurityEvent,TrustedDevice)
    from django.contrib.auth.hashers import make_password,check_password
    from basework.models import Administrator,ApplicationAccess
    from access_control.models import PlatformRoleAssignment
    from basework.tests.test_user_admin import login
    from basework.personal_access import access_code,use_code
    from tools.p2_database import verify,RUN
    if os.environ.get('BASEWORK_P2_INSTANCE')!='upgrade':raise RuntimeError('Только синтетический upgrade')
    verify(connection,'mw_beta_migrator')
    private=RUN/'transition-private.json'
    if phase=='before':
        if private.exists() or User.objects.exists():raise RuntimeError('Синтетическая схема уже заполнена')
        fixture={'users':{},'model':settings.AUTH_USER_MODEL,'label':User._meta.label_lower}
        for key in ('main','reserve','employee','voluntary','blocked','temporary'):
            password=secrets.token_urlsafe(24)
            user=User.objects.create_user('p2-transition-'+key,password)
            state=security.state_for(user)
            SecurityEvent.objects.create(user=user,kind='basework_personal_created')
            entry={'id':str(user.pk),'password':password,'login':user.username,
                   'roles':['basework:main_admin','faq:reader'] if key in ('main','reserve') else ['rooms:reader'] if key=='employee' else []}
            device=None
            if key in ('main','reserve','voluntary'):
                device=Authenticator.objects.create(user=user,name='П1 синтетическая MFA',confirmed=True)
                entry.update(factor_id=device.pk,key=device.key)
                recovery=RecoveryCode.objects.create(user=user,verifier=make_password(secrets.token_urlsafe(24)))
                entry['recovery_id']=str(recovery.pk)
            if key in ('main','reserve'):
                Administrator.objects.create(user=user)
                PlatformRoleAssignment.objects.create(user=user)
            if key=='blocked':
                user.is_active=False;user.save(update_fields=['is_active'])
            if key=='temporary':
                user.set_unusable_password();user.save(update_fields=['password'])
                state.refresh_from_db();entry['old_code']=access_code(user,state)
            if key not in ('blocked','temporary'):
                client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.4.'+str(len(fixture['users'])+1))
                response=login(client,user,password,device)
                if response.status_code!=302:raise AssertionError('П1 вход не выполнен')
                entry['cookies']={k:v.value for k,v in client.cookies.items()}
            state.refresh_from_db()
            permit=RecoveryPermit.objects.create(user=user,token_hash=security.digest(secrets.token_urlsafe(32)),
                version=state.version,expires_at=timezone.now()+timedelta(minutes=20))
            challenge=LoginChallenge.objects.create(user=user,version=state.version,
                credential_hash=user.get_session_auth_hash(),expires_at=timezone.now()+timedelta(minutes=5))
            with connection.cursor() as c:
                c.execute('SELECT password,is_active,archived_at FROM ownership_user WHERE id=%s',[user.pk])
                entry['preserved_user']=list(c.fetchone())
                c.execute('SELECT id,key FROM account_security_authenticator WHERE user_id=%s',[user.pk])
                entry['ciphertexts']=[list(row) for row in c.fetchall()]
                c.execute('SELECT id,verifier FROM account_security_recoverycode WHERE user_id=%s',[user.pk])
                entry['recovery_hashes']=[[str(row[0]),row[1]] for row in c.fetchall()]
                c.execute('SELECT id,kind,occurred_at::text FROM account_security_securityevent WHERE user_id=%s ORDER BY id',[user.pk])
                entry['history']=[list(row) for row in c.fetchall()]
            entry['permit']={'id':str(permit.pk),'token_hash':permit.token_hash,'version':permit.version}
            entry['challenge']={'id':str(challenge.pk),'credential_hash':challenge.credential_hash,'version':challenge.version}
            fixture['users'][key]=entry
        private.write_text(json.dumps(fixture,ensure_ascii=False,indent=2),encoding='utf-8')
        print('PASS: схема П1 содержит шесть синтетических UUID, хеши/MFA/ключи/блокировку/историю и реальные сессии')
        return
    fixture=json.loads(private.read_text(encoding='utf-8'))
    results=json.loads((RUN/'transition-checks.json').read_text(encoding='utf-8')) if '--resume' in sys.argv else []
    def check(ok,name):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL'})
        (RUN/'transition-checks.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    from central.models import Profile,Role,Assignment,Application,Revision,Audit
    from central.registry import prepare
    from tools.p2_seed import manifest
    if '--resume' not in sys.argv:
        check(settings.AUTH_USER_MODEL==fixture['model']=='ownership.User' and User._meta.label_lower==fixture['label'],
              'AUTH_USER_MODEL и app_label сохранены')
        check(not AccountSession.objects.filter(revoked_at__isnull=True).exists(),'Все прежние сессии завершены миграцией')
        check(Assignment.objects.count()==0,'Права из старых общих ролей не придуманы миграцией')
        for key,entry in fixture['users'].items():
            user=User.objects.get(pk=entry['id'])
            with connection.cursor() as c:
                c.execute('SELECT password,is_active,archived_at FROM ownership_user WHERE id=%s',[user.pk])
                check(list(c.fetchone())==entry['preserved_user'],'UUID, хеш и блокировка: '+key)
                c.execute('SELECT id,key FROM account_security_authenticator WHERE user_id=%s',[user.pk])
                check([list(row) for row in c.fetchall()]==entry['ciphertexts'],'Зашифрованная MFA не переписана: '+key)
                c.execute('SELECT id,verifier FROM account_security_recoverycode WHERE user_id=%s',[user.pk])
                check([[str(row[0]),row[1]] for row in c.fetchall()]==entry['recovery_hashes'],'Резервные хеши сохранены: '+key)
                c.execute('SELECT id,kind,occurred_at::text FROM account_security_securityevent WHERE user_id=%s ORDER BY id',[user.pk])
                check([list(row) for row in c.fetchall()]==entry['history'],'История сохранена: '+key)
            permit=RecoveryPermit.objects.get(pk=entry['permit']['id'])
            check(permit.token_hash==entry['permit']['token_hash'] and permit.version<security.state_for(user).version,
                  'Временный ключ сохранён, прежняя версия недействительна: '+key)
            if 'factor_id' in entry:
                check(Authenticator.objects.get(pk=entry['factor_id']).key==entry['key'],'MFA расшифровывается прежним ключом: '+key)
            if key!='temporary':check(check_password(entry['password'],user.password),'Совместимый парольный хеш: '+key)
        root_actions=['open','users.manage','groups.manage','applications.register','application_admins.manage','permissions.assign','sessions.revoke']
        with transaction.atomic():
            for app,port,actions,roles in [('basework',18812,root_actions,[{'code':'main_admin','name':'Главный администратор','actions':root_actions,'delegable':False}]),
                ('faq',18820,['open','read'],[{'code':'reader','name':'Читатель','actions':['open','read'],'delegable':True}]),
                ('rooms',18830,['open','read'],[{'code':'reader','name':'Читатель','actions':['open','read'],'delegable':True}])]:
                prepare(manifest(app,app,port,actions,roles,[]))
                Application.objects.filter(pk=app).update(enabled=True)
            for entry in fixture['users'].values():
                for explicit in entry['roles']:
                    app,code=explicit.split(':')
                    Assignment.objects.create(user_id=entry['id'],role=Role.objects.get(application_id=app,code=code))
            Revision.objects.filter(pk=1).update(value=2)
            Audit.objects.create(revision=2,actor_id=fixture['users']['main']['id'],operation='synthetic_migration_mapping',
                application_id='basework',details={'subjects':len(fixture['users']),'explicit_assignments':5})
        check(Assignment.objects.count()==5,'Перенесены только пять явно указанных назначений, с аудитом')
    users={k:User.objects.get(pk=e['id']) for k,e in fixture['users'].items()}
    devices={k:Authenticator.objects.get(pk=e['factor_id']) for k,e in fixture['users'].items() if 'factor_id' in e}
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection,'mw_beta_web')
    for i,(key,entry) in enumerate(fixture['users'].items()):
        if 'cookies' in entry:
            old=Client(enforce_csrf_checks=True)
            for cookie_name,cookie_value in entry['cookies'].items():old.cookies[cookie_name]=cookie_value
            check(old.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'Прежняя cookie не ожила: '+key)
        client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.5.'+str(i+1))
        if key not in ('blocked','temporary'):
            check(login(client,users[key],entry['password'],devices.get(key)).status_code==302,'Новый парольный/MFA вход: '+key)
            apps=client.get('/api/v1/basework/bootstrap',secure=True).json()['applications']
            expected=['faq'] if key in ('main','reserve') else ['rooms'] if key=='employee' else []
            check(sorted(a['id'] for a in apps)==expected,'Фактические явные права после переноса: '+key)
        elif key=='temporary':
            token=client.get('/auth/csrf',secure=True).json()['csrfToken']
            response=client.post('/auth/basework/access',{'username':entry['login'],'code':entry['old_code'],
                'new_password1':'Rp8fT2','new_password2':'Rp8fT2','csrfmiddlewaretoken':token},secure=True,HTTP_ORIGIN='https://testserver')
            check(response.status_code==400,'Старый код П1 требует контролируемого перевыпуска')
    print('Итог: '+str(len(results))+' проверок синтетического перехода',flush=True)


if __name__=='__main__':main()
