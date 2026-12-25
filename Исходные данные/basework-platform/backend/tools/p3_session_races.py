"""Шесть регрессий транзакций П1 на П3: реальные PostgreSQL-блокировки."""
import json
import secrets
import uuid


def main():
    import django
    django.setup()
    from django.db import connection
    from tools.p3_database import verify,RUN
    from account_security.tests.test_transactions import SecurityConcurrencyTests
    from account_security import services
    from account_security.models import Authenticator
    from ownership.models import User,Organization,Membership
    from basework.models import Administrator
    from central.models import Profile,Assignment,Role
    verify(connection,'mw_beta_migrator')
    results=[]
    for name in sorted(n for n in dir(SecurityConcurrencyTests) if n.startswith('test_')):
        case=SecurityConcurrencyTests(name);case.password=secrets.token_urlsafe(24)
        suffix=uuid.uuid4().hex[:12]
        case.user=User.objects.create_user('p2-session-race-'+suffix,case.password)
        Profile.objects.create(user=case.user,display_name='П3 гонка сессии '+suffix)
        case.org=Organization.objects.create(name='П3 сессия '+suffix)
        Membership.objects.create(user=case.user,organization=case.org,role='owner')
        case.state=services.state_for(case.user)
        case.device=Authenticator.objects.create(user=case.user,name='Синтетический TOTP П3',confirmed=True)
        Administrator.objects.create(user=case.user)
        Assignment.objects.create(user=case.user,role=Role.objects.get(application_id='basework',code='main_admin'))
        getattr(case,name)()
        results.append({'scenario':name,'result':'PASS'})
        (RUN/'session-races.json').write_text(json.dumps({'checks':results,'role':'mw_beta_migrator',
            'note':'Проверка механики гонок. RLS/ACL проверены отдельно настоящим mw_beta_web.'},ensure_ascii=False,indent=2),encoding='utf-8')
        print('PASS: '+name,flush=True)


if __name__=='__main__':main()
