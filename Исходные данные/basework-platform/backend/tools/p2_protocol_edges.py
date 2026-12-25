"""Неверные типы v1 и срока ротации: настоящий middleware и ограниченный PostgreSQL."""
import hashlib
import json
import secrets
import time
import uuid
from contextlib import contextmanager
from pathlib import Path


def main():
    import django
    django.setup()
    from django.db import connection,transaction,DatabaseError
    from django.test import Client
    from ownership.models import User
    from account_security.models import Authenticator,AccountSession
    from account_security import services as security
    from central import services
    from data_isolation.context import scope,StatementSigner
    from basework.tests.test_user_admin import login
    from tools.p2_database import RUN,verify
    verify(connection,'mw_beta_migrator')
    fixture=json.loads((RUN/'synthetic-fixture.json').read_text())
    main_user=User.objects.get(pk=fixture['users']['main']['id'])
    employee=User.objects.get(pk=fixture['users']['employee']['id'])
    factor=Authenticator.objects.get(pk=fixture['users']['main']['factor_id'])
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    runtime=verify(connection,'mw_beta_web');results=[]
    output=RUN/('night-protocol-'+time.strftime('%Y%m%d-%H%M%S')+'.json')
    def record(ok,label,status=None):
        results.append({'check':label,'status':'PASS' if ok else 'FAIL','http':status})
        output.write_text(json.dumps({'runtime':runtime,'checks':results},ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+label+(f' HTTP={status}' if status else ''),flush=True)
    root=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.12.1')
    user=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.12.2')
    assert login(root,main_user,fixture['users']['main']['password'],factor).status_code==302
    assert login(user,employee,fixture['users']['employee']['password']).status_code==302
    service=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.12.3')
    key=fixture['applications']['faq']
    @contextmanager
    def signed(claims):
        marker=scope.set(claims)
        try:
            with transaction.atomic(),connection.execute_wrapper(StatementSigner(connection,uuid.uuid4().hex)):
                yield
        finally:scope.reset(marker)
    with signed({'kind':'control'}):
        root_sid=AccountSession.objects.get(session_hash=security.digest(root.session.session_key)).pk
        user_sid=AccountSession.objects.get(session_hash=security.digest(user.session.session_key)).pk
    actors={'user':{'kind':'control','user':str(employee.pk),'session':str(user_sid)},
            'root':{'kind':'control','user':str(main_user.pk),'session':str(root_sid)},
            'service':{'kind':'control','application':'faq','credential':key['credential_id']}}
    def fingerprint():
        with signed({'kind':'control'}),connection.cursor() as c:
            values=[]
            for table in ('central_revision','central_audit','central_servicecredential','central_handoff','central_applicationsession'):
                c.execute('SELECT to_jsonb(t)::text FROM '+table+' t')
                values.append(sorted(row[0] for row in c.fetchall()))
            return hashlib.sha256(json.dumps(values).encode()).hexdigest()
    def sql(actor,name,*args):
        with signed(actors[actor]):return services.sql(name,*args)
    def rejected_sql(actor,name,label,*args):
        before=fingerprint()
        try:
            with transaction.atomic():sql(actor,name,*args)
        except DatabaseError as exc:ok=exc.__cause__.sqlstate in {'42501','22023','22P02'}
        else:ok=False
        record(ok and fingerprint()==before,'SQL без HTTP: '+label)
    def post(client,route,payload,internal=False):
        headers={'HTTP_X_APPLICATION':'faq','HTTP_X_CREDENTIAL':key['credential_id'],
                 'HTTP_AUTHORIZATION':'Bearer '+key['service_key']} if internal else {
                 'HTTP_ORIGIN':'https://testserver','HTTP_X_CSRFTOKEN':client.get('/auth/csrf',secure=True).json()['csrfToken']}
        return client.post('/api/v1/central/'+route,json.dumps(payload),content_type='application/json',secure=True,**headers)
    def launch():
        verifier=secrets.token_urlsafe(32)
        p={'app':'faq','origin':'https://faq.basework-p2.localhost:18820','attempt':secrets.token_urlsafe(32),
           'challenge':hashlib.sha256(verifier.encode()).hexdigest(),'channel':secrets.token_urlsafe(24),'contract':1}
        response=post(user,'launch',p);assert response.status_code==200
        redeem={'code':response.json()['code'],'attempt':p['attempt'],'verifier':verifier,'channel':p['channel'],
                'origin':p['origin'],'contract':1,'aud':'faq','iss':'https://shell.basework-p2.localhost:18812'}
        return p,redeem
    for label,value in [('null',None),('string','1'),('boolean',True),('float',1.0),('array',[]),('object',{})]:
        with transaction.atomic():
            p,redeem=launch()
            before=fingerprint()
            response=post(user,'launch',{**p,'contract':value})
            record(response.status_code in (400,403) and fingerprint()==before,'Launch отклоняет '+label+' без изменений',response.status_code)
            before=fingerprint()
            response=post(service,'internal/redeem',{**redeem,'contract':value},True)
            record(response.status_code in (400,403) and fingerprint()==before,'Redeem отклоняет '+label+' без изменений',response.status_code)
            _,redeem=launch();response=post(service,'internal/redeem',redeem,True);assert response.status_code==200
            grant=response.json()
            p={'sid':grant['sid'],'sub':grant['sub'],'assignment_revision':grant['assignment_revision'],
               'session_generation':grant['session_generation'],'action':'read','resource_type':'document','resource_id':'faq',
               'contract':value,'aud':'faq','iss':redeem['iss']}
            response=post(service,'internal/authorize',p,True)
            record(response.status_code in (400,403),'Authorize отклоняет '+label,response.status_code)
            transaction.set_rollback(True)
    for label,value in [('null',None),('string','5'),('boolean',True),('float',1.5),('array',[]),('object',{}),('negative',-1),('above_limit',301)]:
        with transaction.atomic():
            revision=root.get('/api/v1/central/state',secure=True).json()['revision']
            before=fingerprint()
            response=post(root,'change',{'operation':'credential_rotate','payload':{'application':'faq','overlap_seconds':value},'revision':revision})
            record(response.status_code in (400,403) and fingerprint()==before,'Ротация отклоняет '+label+' без изменений',response.status_code)
            # Даже дефектный ответ не оставляет новое удостоверение или бесконечный expires_at.
            transaction.set_rollback(True)
    for label,value in [('missing',None),('null',None),('string','1'),('boolean',True),('float',1.0),('array',[]),('object',{})]:
        with transaction.atomic():
            p,redeem=launch()
            invalid={**p,'contract':value}
            if label=='missing':invalid.pop('contract')
            rejected_sql('user','central_launch','launch '+label,invalid,hashlib.sha256(secrets.token_bytes(32)).hexdigest())
            invalid={**redeem,'contract':value}
            if label=='missing':invalid.pop('contract')
            token_hash=hashlib.sha256(secrets.token_bytes(32)).hexdigest()
            rejected_sql('service','central_redeem','redeem '+label,invalid,security.digest(redeem['code']),token_hash)
            grant=sql('service','central_redeem',redeem,security.digest(redeem['code']),token_hash)
            invalid={**grant,'contract':value,'action':'read','resource_type':'document','resource_id':'faq'}
            if label=='missing':invalid.pop('contract')
            rejected_sql('service','central_authorize','authorize '+label,invalid,token_hash)
            transaction.set_rollback(True)
    for label,value in [('missing',None),('null',None),('string','5'),('boolean',True),('float',1.5),('array',[]),('object',{}),('negative',-1),('above_limit',301)]:
        with transaction.atomic():
            revision=root.get('/api/v1/central/state',secure=True).json()['revision']
            payload={'application':'faq','id':str(uuid.uuid4()),'secret_hash':hashlib.sha256(secrets.token_bytes(32)).hexdigest(),'overlap_seconds':value}
            if label=='missing':payload.pop('overlap_seconds')
            rejected_sql('root','central_apply','ротация '+label,'credential_rotate',payload,revision)
            transaction.set_rollback(True)
    for seconds in (0,1,300):
        with transaction.atomic():
            revision=root.get('/api/v1/central/state',secure=True).json()['revision']
            response=post(root,'change',{'operation':'credential_rotate','payload':{'application':'faq','overlap_seconds':seconds},'revision':revision})
            record(response.status_code==200,'Ротация принимает '+str(seconds)+' секунд',response.status_code)
            with signed({'kind':'control'}),connection.cursor() as c:
                c.execute("SELECT count(*)=0 FROM central_servicecredential WHERE application_id='faq' AND revoked_at IS NULL AND id<>%s AND (expires_at IS NULL OR expires_at>clock_timestamp()+%s*interval '1 second')",[response.json()['credential_id'],seconds])
                record(c.fetchone()==(True,),'Старые ключи ограничены '+str(seconds)+' секундами')
            transaction.set_rollback(True)
    with transaction.atomic():
        _,redeem=launch();response=post(service,'internal/redeem',redeem,True)
        record(response.status_code==200,'Корректный v1 обмен сохранён',response.status_code)
        transaction.set_rollback(True)
    if any(row['status']=='FAIL' for row in results):raise SystemExit(1)


if __name__=='__main__':main()
