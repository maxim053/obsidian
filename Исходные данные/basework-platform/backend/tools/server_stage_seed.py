"""Только синтетическая среда П7; явные исходные роли, ключи и личности."""
import json
import os
import secrets
import uuid
from pathlib import Path
from tools.server_database import RUN, verify
from config.server_guard import read_manifest


def manifest(app, title, port, actions, roles, resource_types):
    origins = read_manifest()['origins']
    origin = origins['central' if app == 'basework' else app]
    return {'id': app, 'title': title, 'ui_origin': origin, 'backend_origin': origin,
        'embed_path': '/p2/' if app == 'basework' else '/embed/', 'contract_major': 1,
        'capabilities': ['registry.v1', 'handoff.v1', 'permissions.v1', 'identity.v1'] + ([] if app == 'basework' else ['embed.v1', 'draft.v1']),
        'ui_release': {'basework': '1.0.0', 'faq': '1.1.2', 'rooms': '1.0.8'}[app],
        'schema_version': '1.0.0', 'theme_version': '1.0.0', 'actions': actions,
        'delegable_actions': [a for a in actions if a != 'permissions.assign'] if app != 'basework' else [],
        'resource_types': resource_types, 'roles': roles,
        **({} if app == 'basework' else {'routes': ['/overview', '/draft', '/record/:id']})}


def main():
    if read_manifest()['deployment'] != 'stage':
        raise RuntimeError('Синтетические пользователи запрещены в production')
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
            ('main','Главный администратор П7',True,None,True),
            ('reserve','Резервный администратор П7',True,None,True),
            ('employee','Сотрудник П7',False,None,False),
            ('faq-admin','Администратор справочника П7',False,'faq',False),
            ('voluntary','Сотрудник с MFA П7',False,None,True),
            ('reader','Читатель П7',False,None,False),
            ('other','Другой сотрудник П7',False,None,False),
            ('unassigned','Без назначений П7',False,None,False)]:
            password=secrets.token_urlsafe(24)
            prefix = 'p7'
            user=User.objects.create_user(prefix+'-'+code,password)
            security.state_for(user)
            security.event(user,'basework_personal_created')
            Profile.objects.create(user=user,display_name=name.replace('П7', prefix.upper().replace('P','П')))
            entry={'id':str(user.pk),'login':user.username,'password':password}
            if factor:
                device=Authenticator.objects.create(user=user,name='Синтетический TOTP П7',confirmed=True)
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
    with os.fdopen(os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as out:
        json.dump(fixture,out,ensure_ascii=False,indent=2)
    print('PASS: синтетические UUID, явные роли и ключи сохранены только в runtime')


if __name__=='__main__':main()
