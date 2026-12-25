"""SQL/ACL П2 и регрессия изоляции П1 настоящей ограниченной runtime-ролью."""
import json
import secrets
import uuid
from datetime import timedelta
from pathlib import Path


def main():
    import django
    django.setup()
    import psycopg
    from django.db import connection,transaction,DatabaseError
    from django.utils import timezone
    from ownership.models import User,Organization,Membership,Cabinet
    from access_control.models import Grant,SyntheticRecord
    from account_security.models import AccountSession
    from account_security import services as security
    from central.models import Profile
    from central.sql_install import TABLES
    from central.health import ready
    from data_isolation.context import scope,StatementSigner
    from tools.server_database import verify,RUN
    from config.server_guard import read_manifest
    if read_manifest()['deployment'] != 'stage':
        raise RuntimeError('SQL-проверки только в синтетическом П7')
    verify(connection,'mw_beta_migrator')
    suffix=uuid.uuid4().hex[:8]
    user=User.objects.create_user('p2-sql-'+suffix,secrets.token_urlsafe(24));state=security.state_for(user)
    Profile.objects.create(user=user,display_name='SQL П2 '+suffix)
    orgs=[Organization.objects.create(name='П2 изоляция '+suffix+' '+str(i)) for i in range(2)]
    member=Membership.objects.create(user=user,organization=orgs[0],role='observer')
    cabinets=[Cabinet.objects.create(organization=org,name='П2',marketplace='fixture') for org in orgs]
    rows=[SyntheticRecord.objects.create(organization=org,cabinet=c,value=i) for i,(org,c) in enumerate(zip(orgs,cabinets))]
    Grant.objects.create(organization=orgs[0],cabinet=cabinets[0],membership=member,resource='synthetic_record',action='view')
    session=AccountSession.objects.create(user=user,session_hash=security.digest(secrets.token_urlsafe(32)),
        credential_hash=user.get_session_auth_hash(),version=state.version,level='full',expires_at=timezone.now()+timedelta(minutes=20))
    password=Path('/run/secrets/db_web_password').read_text().strip()
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=password)
    identity=verify(connection,'mw_beta_web');results=[]
    def check(ok,name):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL'})
        (RUN/('sql-checks-'+suffix+'.json')).write_text(json.dumps({'runtime':identity,'checks':results},ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    def denied(statement):
        try:
            with transaction.atomic(),connection.cursor() as c:c.execute(statement);transaction.set_rollback(True)
        except DatabaseError as e:return e.__cause__.sqlstate=='42501'
        return False
    with connection.cursor() as c:
        c.execute('SELECT rolcreatedb,rolcreaterole,rolbypassrls,rolsuper,rolreplication FROM pg_roles WHERE rolname=current_user')
        check(c.fetchone()==(False,)*5,'Runtime LOGIN без повышенных флагов')
        c.execute("SELECT count(*) FROM pg_class WHERE relname=ANY(%s) AND pg_get_userbyid(relowner)=current_user",[list(TABLES)])
        check(c.fetchone()==(0,),'Runtime не владеет центральными таблицами')
        for table in TABLES:
            c.execute('SELECT count(*) FROM public.'+table)
            check(c.fetchone()==(0,),'RLS без подписи: '+table)
    for statement,name in [('CREATE TABLE public.forbidden_p2(id int)','DDL'),
        ('UPDATE central_assignment SET active=true','подмена назначений'),('DELETE FROM central_audit','удаление истории'),
        ('INSERT INTO central_revision VALUES(99,1)','прямая новая ревизия'),('SELECT secret FROM mw_isolation.key','чтение SQL-ключа'),
        ('SET ROLE mw_beta_migrator','повышение SQL-роли'),("SELECT pg_read_file('/etc/passwd')",'чтение файлов сервера'),
        ("SELECT central_has(gen_random_uuid(),'faq','read')",'вызов внутреннего разрешающего helper'),
        ('SELECT central_revoke_access(gen_random_uuid())','вызов внутреннего отзыва доступов'),
        ('SELECT basework_authorize_admin(gen_random_uuid())','старый административный обход')]:
        check(denied(statement),'SQL запрещён: '+name)
    try:
        psycopg.connect(host='postgres',port=5432,dbname='postgres',user='mw_beta_web',password=password,connect_timeout=3).close()
    except psycopg.OperationalError as e:check('permission denied for database' in str(e) and 'CONNECT privilege' in str(e),'Чужая PostgreSQL база недоступна runtime')
    else:check(False,'Чужая PostgreSQL база недоступна runtime')
    claims={'kind':'record','user':str(user.pk),'session':str(session.pk),'organization':str(orgs[0].pk),
        'cabinet':str(cabinets[0].pk),'resource':'synthetic_record','action':'view'}
    def signed(value):
        marker=scope.set(value)
        try:
            with transaction.atomic(),connection.execute_wrapper(StatementSigner(connection,uuid.uuid4().hex)),connection.cursor() as c:
                c.execute('SELECT id FROM access_control_syntheticrecord ORDER BY id')
                return {row[0] for row in c.fetchall()}
        finally:scope.reset(marker)
    check(signed(claims)=={rows[0].pk},'Сохранена SQL-изоляция П1: только назначенный кабинет')
    check(signed({**claims,'cabinet':str(cabinets[1].pk),'organization':str(orgs[1].pk)})==set(),'Подписанный, но неразрешённый чужой кабинет закрыт')
    check(signed({**claims,'user':str(uuid.uuid4())})==set(),'Подмена UUID подписанного субъекта не даёт доступ')
    with transaction.atomic(),connection.cursor() as c:
        c.execute("SELECT set_config('mw.isolation_payload',%s,true),set_config('mw.isolation_signature','fake',true)",[json.dumps(claims)])
        c.execute('SELECT count(*) FROM central_profile');check(c.fetchone()==(0,),'Поддельная GUC-подпись не проходит RLS')
    marker=scope.set({'kind':'control'})
    try:
        with transaction.atomic(),connection.execute_wrapper(StatementSigner(connection,uuid.uuid4().hex)),connection.cursor() as c:
            check(ready(c),'Readiness проверяет новую RLS/ACL и версию миграции')
            c.execute('SELECT count(*) FROM central_profile')
            check(c.fetchone()[0]>0,'Штатная подписанная операция читает центральный контур')
            with connection.connection.cursor() as raw:
                raw.execute('SELECT count(*) FROM central_assignment')
                check(raw.fetchone()==(0,),'Подпись нельзя перенести на другой SQL')
    finally:scope.reset(marker)
    print('Итог: '+str(len(results))+' SQL-проверок',flush=True)


if __name__=='__main__':main()
