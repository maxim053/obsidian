"""Новые личности только своего PostgreSQL П1 для браузерной приёмки."""
import json
import secrets
import uuid
from pathlib import Path

OUTPUT=Path('/run/basework-p1/browser-credentials.json')
def main(action):
    import django
    django.setup()
    from tools.p1_database import verify_instance
    verify_instance()
    from ownership.models import User
    from account_security import services
    from account_security.models import Authenticator,SecurityEvent
    from basework.models import ApplicationAccess,Administrator
    from access_control.models import PlatformRoleAssignment
    from basework.services import revoke_application
    if action=='create':
        if OUTPUT.exists():raise RuntimeError('Фикстура уже существует; повтор не разрешён')
        suffix=uuid.uuid4().hex[:10]
        result={}
        for role in ('user','admin'):
            password=secrets.token_urlsafe(32)
            user=User.objects.create_user('p1-browser-'+role+'-'+suffix,password)
            services.event(user,'p1_browser_fixture')
            for app in ('faq','rooms'):ApplicationAccess.objects.create(user=user,application=app)
            entry={'id':str(user.pk),'username':user.username,'password':password}
            if role=='admin':
                PlatformRoleAssignment.objects.create(user=user)
                Administrator.objects.create(user=user)
                factor=Authenticator.objects.create(user=user,name='Браузерный TOTP П1',confirmed=True)
                entry.update(factor_hex=factor.bin_key.hex(),step=factor.step,t0=factor.t0,digits=factor.digits,drift=factor.drift)
            result[role]=entry
        with OUTPUT.open('x',encoding='utf-8') as stream:json.dump(result,stream)
        print('PASS: созданы две новые синтетические личности; секреты только в runtime')
        return
    entries=json.loads(OUTPUT.read_text())
    user=User.objects.get(pk=entries['user']['id'])
    if not user.username.startswith('p1-browser-user-') or not SecurityEvent.objects.filter(user=user,kind='p1_browser_fixture').exists():
        raise RuntimeError('Это не собственная синтетическая личность')
    if action=='revoke':
        access=ApplicationAccess.objects.get(user=user,application='faq',revoked_at__isnull=True)
        revoke_application(access.pk)
    elif action=='restore':
        if ApplicationAccess.objects.filter(user=user,application='faq',revoked_at__isnull=True).exists():
            raise RuntimeError('Действующее назначение уже есть; повтор не нужен')
        ApplicationAccess.objects.create(user=user,application='faq')
    else:raise RuntimeError('Неизвестное действие')
    print('PASS: выполнена операция '+action+' только собственной фикстуры')

if __name__=='__main__':
    import sys
    main(sys.argv[1])
