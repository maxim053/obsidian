"""Приёмка недельных полномочий только в отдельном синтетическом кластере."""
from datetime import datetime, timedelta
import hashlib
import json
from pathlib import Path
import secrets
import sys
import uuid
from zoneinfo import ZoneInfo

RUN = Path('/run/basework-p2')


def marker():
    if json.loads((RUN/'weekly-synthetic.json').read_text()) != {'project':'basework-weekly-20261109','synthetic_only':True}:
        raise RuntimeError('Нужен отдельный синтетический экземпляр недельного сбора')


def seed():
    from tools.p2_seed import main, manifest
    main()
    from central.registry import prepare
    from central.models import Application, Profile, Role, Assignment, ServiceCredential
    from ownership.models import User
    from account_security import services
    from django.db import transaction
    path=RUN/'weekly-fixture.json'
    if path.exists():
        raise RuntimeError('Проверочные владельцы уже созданы')
    actions=['open','integrations.read','integrations.write','integrations.refresh']
    value=manifest('external-ads','Внешняя реклама',19976,actions,[
        {'code':'editor','name':'Редактор','actions':actions,'delegable':True},
        {'code':'reader','name':'Читатель','actions':['open','integrations.read'],'delegable':True}],['placement'])
    fixture={'secret':secrets.token_urlsafe(32)}
    with transaction.atomic():
        prepare(value)
        Application.objects.filter(pk='external-ads').update(enabled=True)
        for code in ('editor','reader','other'):
            user=User.objects.create_user('weekly-'+code,secrets.token_urlsafe(24))
            services.state_for(user)
            Profile.objects.create(user=user,display_name='Недельный '+code)
            assignment=Assignment.objects.create(user=user,role=Role.objects.get(application_id='external-ads',code='reader' if code=='reader' else 'editor'))
            fixture[code]={'id':str(user.pk),'assignment':str(assignment.pk)}
        credential=ServiceCredential.objects.create(application_id='external-ads',secret_hash=services.digest(fixture['secret']))
        fixture['credential']=str(credential.pk)
    with path.open('x') as stream: json.dump(fixture,stream)
    print('Проверочные владельцы созданы; секреты сохранены только в runtime')


def check():
    import psycopg
    from django.conf import settings
    from django.db import connection
    from django.test import Client
    from tools.p2_database import verify
    verify(connection,'mw_beta_web')
    fixture=json.loads((RUN/'weekly-fixture.json').read_text())
    client=Client()
    current=datetime.now(ZoneInfo('Europe/Moscow'))
    due=(current-timedelta(days=current.weekday())).replace(hour=9,minute=0,second=0,microsecond=0)
    if not due<=current<due+timedelta(days=1):
        raise RuntimeError('Полный прогон выдачи запускается в окне понедельник 09:00 — вторник 09:00 МСК')
    slot=due.date().isoformat()
    prefix=uuid.uuid4().hex
    payload={'sub':fixture['editor']['id'],'job_id':prefix,'binding_sha256':hashlib.sha256(prefix.encode()).hexdigest(),
             'action':'integrations.refresh','scheduled_for':slot,'contract':1,'aud':'external-ads','iss':settings.CENTRAL_ISSUER}
    records=[]

    def api(operation, p=None, expected=200, **headers):
        response=client.post('/api/v1/central/internal/scheduled-job-'+operation,
            data=json.dumps(payload if p is None else p),content_type='application/json',secure=True,
            **{'HTTP_X_APPLICATION':'external-ads','HTTP_X_CREDENTIAL':fixture['credential'],
               'HTTP_AUTHORIZATION':'Bearer '+fixture['secret'],**headers})
        records.append({'operation':operation,'status':response.status_code,'expected':expected})
        assert response.status_code==expected,(len(records),response.status_code,response.json())
        return response.json()

    operator=psycopg.connect(host='postgres',dbname='mw_beta',user='mw_beta_migrator',
                            password=Path('/run/secrets/db_migrator_password').read_text().strip(),autocommit=True)
    try:
        existing=operator.execute('SELECT job_id,binding_sha256 FROM central_scheduledjobgrant WHERE subject_id=%s AND scheduled_for=%s',
                                  (fixture['editor']['id'],slot)).fetchone()
        if existing:
            prefix=existing[0]
            payload.update(job_id=existing[0],binding_sha256=existing[1])
        granted=api('issue')
        assert api('issue')['grant_id']==granted['grant_id']
        assert api('authorize')['grant_id']==granted['grant_id']
        assert operator.execute('SELECT count(*) FROM account_security_accountsession WHERE user_id=%s',(fixture['editor']['id'],)).fetchone()[0]==0
        api('issue',{**payload,'job_id':uuid.uuid4().hex},403)
        api('issue',{**payload,'binding_sha256':'b'*64},403)
        api('authorize',{**payload,'binding_sha256':'b'*64},403)
        api('authorize',{**payload,'sub':fixture['other']['id']},403)
        api('issue',{**payload,'sub':fixture['reader']['id'],'job_id':uuid.uuid4().hex},403)
        api('issue',{**payload,'action':'ambassadors.collect'},400)
        api('issue',{**payload,'contract':True},400)
        api('issue',{**payload,'scheduled_for':'not-a-date'},400)
        for shift in (-7,1,7):
            api('issue',{**payload,'scheduled_for':(due+timedelta(days=shift)).date().isoformat()},403)
        api('issue',expected=403,HTTP_ORIGIN='https://invalid.example')
        api('issue',expected=403,HTTP_AUTHORIZATION='Bearer '+'x'*43)
        api('issue',expected=403,HTTP_X_APPLICATION='faq')
        with connection.cursor() as cursor:
            for sql in ('SELECT * FROM central_scheduledjobgrant',"DELETE FROM central_scheduledjobgrant"):
                try: cursor.execute(sql)
                except Exception: records.append({'sql_denied':sql.split()[0]})
                else: raise AssertionError('Runtime получил прямой доступ к полномочиям')
        try: operator.execute('DELETE FROM central_scheduledjobgrant WHERE job_id=%s',(prefix,))
        except psycopg.Error: records.append({'immutable':'PASS'})
        else: raise AssertionError('История полномочия удаляется')
        operator.execute('UPDATE central_servicecredential SET revoked_at=clock_timestamp() WHERE id=%s',(fixture['credential'],))
        api('authorize',expected=403)
        operator.execute('UPDATE central_servicecredential SET revoked_at=NULL WHERE id=%s',(fixture['credential'],))
        operator.execute('UPDATE ownership_user SET is_active=false WHERE id=%s',(fixture['editor']['id'],))
        api('authorize',expected=403)
        operator.execute('UPDATE ownership_user SET is_active=true WHERE id=%s',(fixture['editor']['id'],))
        operator.execute('UPDATE central_application SET enabled=false WHERE id=%s',('external-ads',))
        api('authorize',expected=403)
        operator.execute('UPDATE central_application SET enabled=true WHERE id=%s',('external-ads',))
        operator.execute('UPDATE central_assignment SET active=false WHERE id=%s',(fixture['editor']['assignment'],))
        operator.execute('UPDATE central_profile SET assignment_revision=assignment_revision+1 WHERE user_id=%s',(fixture['editor']['id'],))
        api('authorize',expected=403)
        operator.execute('UPDATE central_assignment SET active=true WHERE id=%s',(fixture['editor']['assignment'],))
        operator.execute('UPDATE central_profile SET assignment_revision=assignment_revision+1 WHERE user_id=%s',(fixture['editor']['id'],))
        api('authorize',expected=403)
        api('issue',expected=403)
        count=operator.execute('SELECT count(*) FROM central_scheduledjobgrant WHERE subject_id=%s AND scheduled_for=%s',(fixture['editor']['id'],slot)).fetchone()[0]
        assert count==1
    finally:
        operator.close()
    (RUN/'weekly-checks.json').write_text(json.dumps({'result':'PASS','checks':records,'count':len(records)},ensure_ascii=False,indent=2))
    print('PASS: проверок настоящего HTTP/SQL-контракта:',len(records))


if __name__=='__main__':
    marker()
    import django
    django.setup()
    {'seed':seed,'check':check}[sys.argv[1]]()
