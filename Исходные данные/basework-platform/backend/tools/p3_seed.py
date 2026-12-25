"""Только синтетическая среда П3; явные исходные роли, ключи и личности."""
import json
import os
import secrets
import uuid
from pathlib import Path
from tools.p3_database import RUN, verify


def manifest(app, title, port, actions, roles, resource_types):
    p4 = os.environ.get('BASEWORK_PROFILE') == 'basework-p4'
    p5 = os.environ.get('BASEWORK_PROFILE') == 'basework-p5'
    suffix = 'p4' if p4 or p5 else 'p3'
    port += 200 if p5 else 100 if p4 else 0
    return {'id':app,'title':title,'ui_origin':f'https://{app if app != "basework" else "shell"}.basework-{suffix}.localhost:{port}',
        'embed_path':'/p2/' if app=='basework' else '/embed/','backend_origin':f'https://127.0.0.1:{port if app != "basework" else port+1}',
        'contract_major':1,'capabilities':['registry.v1','handoff.v1','permissions.v1','identity.v1'] + ([] if app=='basework' else ['embed.v1','draft.v1']),
        'ui_release':'1.0.0','schema_version':'1.0.0','theme_version':'1.0.0','actions':actions,
        'delegable_actions':[a for a in actions if a!='permissions.assign'] if app!='basework' else [],
        'resource_types':resource_types,'roles':roles, **({} if app=='basework' else {'routes':['/overview','/draft','/record/:id']})}


def main():
    import django
    django.setup()
    from django.db import connection,transaction
    from django.contrib.auth.hashers import make_password
    from central.registry import prepare
    from central.models import Profile,Application,Role,Assignment,ServiceCredential,AppAdministrator
    from ownership.models import User
    from basework.models import Administrator
    from account_security.models import Authenticator,RecoveryCode
    from account_security import services as security
    verify(connection,'mw_beta_migrator')
    output = RUN/'synthetic-fixture.json'
    if output.exists():
        raise SystemExit('Синтетический набор уже существует; повтор запрещён')
    root_actions=['open','users.manage','groups.manage','applications.register','application_admins.manage','permissions.assign','sessions.revoke']
    manifests=[manifest('basework','BaseWork',18912,root_actions,[
        {'code':'main_admin','name':'Главный администратор','actions':root_actions,'delegable':False}],[])]
    for app,title,port,acts,resources in [
        ('faq','Справочник',18920,['open','read','edit','permissions.assign'],['document']),
        ('rooms','Переговорки',18930,['open','read','booking.create','booking.update_own','booking.cancel_own','booking.update_any','booking.cancel_any','permissions.assign'],['room','booking'])]:
        manifests.append(manifest(app,title,port,acts,[
            {'code':'reader','name':'Читатель','actions':['open','read'],'delegable':True},
            {'code':'editor','name':'Редактор' if app=='faq' else 'Сотрудник','actions':['open','read','edit'] if app=='faq' else ['open','read','booking.create','booking.update_own','booking.cancel_own'],'delegable':True},
            {'code':'application_admin','name':'Администратор приложения','actions':acts,'delegable':False}],resources))
    fixture={'users':{},'applications':{}}
    with transaction.atomic():
        for m in manifests:
            prepared=prepare(m)
            Application.objects.filter(pk=m['id']).update(enabled=True)
            fixture['applications'][m['id']]={'prepared':str(prepared.pk),'digest':prepared.digest}
        for code,name,main_admin,app_admin,factor in [
            ('main','Главный администратор П3',True,None,True),
            ('reserve','Резервный администратор П3',True,None,True),
            ('employee','Сотрудник П3',False,None,False),
            ('faq-admin','Администратор справочника П3',False,'faq',False),
            ('voluntary','Сотрудник с MFA П3',False,None,True),
            ('reader','Читатель П3',False,None,False),
            ('other','Другой сотрудник П3',False,None,False),
            ('unassigned','Без назначений П3',False,None,False)]:
            password=secrets.token_urlsafe(24)
            prefix = 'p4' if os.environ.get('BASEWORK_PROFILE') == 'basework-p4' else 'p3'
            if os.environ.get('BASEWORK_PROFILE') == 'basework-p5':
                prefix = 'p5'
                if code == 'faq-admin':
                    app_admin, name = 'rooms', 'Администратор переговорок П5'
            user=User.objects.create_user(prefix+'-'+code,password)
            security.state_for(user)
            security.event(user,'basework_personal_created')
            Profile.objects.create(user=user,display_name=name.replace('П3', prefix.upper().replace('P','П')))
            entry={'id':str(user.pk),'login':user.username,'password':password}
            if factor:
                device=Authenticator.objects.create(user=user,name='Синтетический TOTP П3',confirmed=True)
                entry['totp_key']=device.key
                entry['factor_id']=device.pk
                code_value=secrets.token_urlsafe(24)
                RecoveryCode.objects.create(user=user,verifier=make_password(code_value))
                entry['recovery_code']=code_value
            if main_admin:
                Administrator.objects.create(user=user)
                Assignment.objects.create(user=user,role=Role.objects.get(application_id='basework',code='main_admin'))
            if app_admin:
                AppAdministrator.objects.create(user=user,application_id=app_admin)
            if code not in {'unassigned'}:
                for app in ('faq','rooms'):
                    Assignment.objects.create(user=user,role=Role.objects.get(application_id=app,code='editor' if code in {'employee','other'} else 'reader'))
            fixture['users'][code]=entry
        for app in ('faq','rooms'):
            key=secrets.token_urlsafe(32)
            credential=ServiceCredential.objects.create(application_id=app,secret_hash=security.digest(key))
            fixture['applications'][app].update(credential_id=str(credential.pk),service_key=key)
    with output.open('x',encoding='utf-8') as out:
        json.dump(fixture,out,ensure_ascii=False,indent=2)
    print('PASS: синтетические UUID, явные роли и ключи сохранены только в runtime')


if __name__=='__main__':main()
