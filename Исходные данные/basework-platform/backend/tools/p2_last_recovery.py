"""Последний действующий администратор при восстановлении резервного аккаунта."""
import json
import os
import uuid
from pathlib import Path


def main():
    import django
    django.setup()
    import psycopg
    from django.db import connection
    from django.test import Client
    from ownership.models import User
    from account_security.models import Authenticator
    from basework.tests.test_user_admin import login
    from tools.p2_database import verify,RUN
    if os.environ['BASEWORK_P2_INSTANCE']!='upgrade':raise RuntimeError('Только синтетический upgrade')
    verify(connection,'mw_beta_migrator')
    fixture=json.loads((RUN/'transition-private.json').read_text())['users']
    root=fixture['main'];reserve=fixture['reserve']
    user=User.objects.get(pk=root['id']);factor=Authenticator.objects.get(pk=root['factor_id'])
    operator_password=connection.settings_dict['PASSWORD']
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection,'mw_beta_web')
    results=[];run_id=uuid.uuid4().hex[:8]
    def check(ok,name,**extra):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL',**extra})
        (RUN/('last-recovery-'+run_id+'.json')).write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.11.1')
    check(login(client,user,root['password'],factor).status_code==302,'Главный вошёл с MFA')
    with psycopg.connect(host='postgres',port=5432,dbname='mw_beta',user='mw_beta_migrator',password=operator_password,autocommit=True) as operator:
        operator.execute('UPDATE account_security_accountsecurity SET recovery_required=true WHERE user_id=%s',[reserve['id']])
        try:
            for operation,payload in [('block',{'user':root['id'],'active':False}),('main_admin',{'user':root['id'],'active':False})]:
                revision=client.get('/api/v1/central/state',secure=True).json()['revision']
                token=client.get('/auth/csrf',secure=True).json()['csrfToken']
                response=client.post('/api/v1/central/change',json.dumps({'operation':operation,'payload':payload,'revision':revision}),
                    content_type='application/json',secure=True,HTTP_ORIGIN='https://testserver',HTTP_X_CSRFTOKEN=token)
                check(response.status_code==409 and response.json().get('error')=='central_last_administrator',
                    'Восстанавливающийся резервный аккаунт не заменяет действующего: '+operation,http=response.status_code)
        finally:
            operator.execute('UPDATE account_security_accountsecurity SET recovery_required=false WHERE user_id=%s',[reserve['id']])
            operator.execute('UPDATE ownership_user SET is_active=true WHERE id=%s',[root['id']])


if __name__=='__main__':main()
