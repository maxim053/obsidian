"""Шесть прежних конкурентных сценариев на новой PostgreSQL П1, без SQLite/пропусков."""
import json
import secrets
import uuid
from pathlib import Path

def main():
    import django
    django.setup()
    from tools.p1_database import verify_instance
    from account_security.tests.test_transactions import SecurityConcurrencyTests
    from account_security import services
    from account_security.models import Authenticator
    from ownership.models import User,Organization,Membership
    verify_instance()
    results=[]
    for name in sorted(n for n in dir(SecurityConcurrencyTests) if n.startswith('test_')):
        case=SecurityConcurrencyTests(name)
        case.password=secrets.token_urlsafe(24)
        suffix=uuid.uuid4().hex[:12]
        case.user=User.objects.create_user('p1-concurrency-'+suffix,case.password)
        case.org=Organization.objects.create(name='Синтетическая конкуренция П1 '+suffix)
        Membership.objects.create(user=case.user,organization=case.org,role='owner')
        case.state=services.state_for(case.user)
        case.device=Authenticator.objects.create(user=case.user,name='Синтетический TOTP П1',confirmed=True)
        getattr(case,name)()
        results.append({'scenario':name,'result':'PASS'})
        print('PASS: '+name,flush=True)
    Path('/run/basework-p1/concurrency.json').write_text(json.dumps({'passed':len(results),'failed':0,'skipped':0,
        'role':'mw_beta_migrator','database':'mw_beta','checks':results,
        'note':'Операторская роль проверяет конкурентную механику. RLS runtime отдельно в postgresql-checks.json.'},ensure_ascii=False,indent=2))

if __name__=='__main__':main()
