"""Поведенческая приёмка переноса на новом PostgreSQL и настоящем runtime LOGIN."""
import json
import secrets
import time
import uuid
from pathlib import Path
from urllib.parse import urlencode


def main():
    import django
    django.setup()
    from django.conf import settings
    from django.db import connection,transaction,DatabaseError
    from django.test import Client
    from django.test.utils import setup_test_environment
    from django.utils import timezone
    from django.contrib.auth.hashers import make_password
    from account_security import services as security
    from account_security.models import AccountSession,Authenticator,RecoveryCode
    from basework.models import Administrator,ApplicationAccess
    from basework.tests.test_user_admin import login,post
    from ownership.models import User,Organization,Membership,Cabinet
    from access_control.models import PlatformRoleAssignment,Grant,SyntheticRecord
    from data_isolation.context import scope,StatementSigner,record_scope
    from tools.p1_database import verify_instance
    from tools.financial_web_contract import verify as verify_finance
    from tools.basework_user_admin_contract import verify as verify_admin
    from tools.p1_database import PROJECT
    import psycopg

    verify_instance()
    setup_test_environment()
    results=[]
    def check(value,label):
        if not value:
            raise AssertionError(label)
        results.append({'проверка':label,'результат':'PASS'})
        print('PASS: '+label,flush=True)
    with connection.cursor() as c:
        verify_finance(c);verify_admin(c)
        c.execute('SELECT count(*) FROM django_migrations')
        migrations=c.fetchone()[0]
    check(migrations>=40,'необходимый граф миграций и SQL-контракты')
    pw=secrets.token_urlsafe(32)
    suffix=uuid.uuid4().hex[:10]
    user=User.objects.create_user('p1-user-'+suffix,pw)
    other=User.objects.create_user('p1-other-'+suffix,pw)
    admin=User.objects.create_user('p1-admin-'+suffix,pw)
    PlatformRoleAssignment.objects.create(user=admin)
    Administrator.objects.create(user=admin)
    factor=Authenticator.objects.create(user=admin,name='Синтетический TOTP П1',confirmed=True)
    access=ApplicationAccess.objects.create(user=user,application='faq')
    org=Organization.objects.create(name='П1 организация А '+suffix)
    org2=Organization.objects.create(name='П1 организация Б '+suffix)
    member=Membership.objects.create(organization=org,user=user,role='observer')
    cabinet=Cabinet.objects.create(organization=org,name='Синтетический А',marketplace='fixture')
    cabinet2=Cabinet.objects.create(organization=org2,name='Синтетический Б',marketplace='fixture')
    row=SyntheticRecord.objects.create(organization=org,cabinet=cabinet,value=11)
    foreign=SyntheticRecord.objects.create(organization=org2,cabinet=cabinet2,value=22)
    Grant.objects.create(organization=org,cabinet=cabinet,membership=member,resource='synthetic_record',action='view')
    code=secrets.token_urlsafe(24)
    RecoveryCode.objects.create(user=admin,verifier=make_password(code))
    migrator=connection.settings_dict['PASSWORD']
    web=Path('/run/secrets/db_web_password').read_text().strip()
    def switch(role):
        connection.close()
        connection.settings_dict.update(USER='mw_beta_'+role,PASSWORD=web if role=='web' else migrator)
        with connection.cursor() as c:
            c.execute("SELECT session_user,current_user,current_setting('cluster_name')")
            check(c.fetchone()==('mw_beta_'+role,'mw_beta_'+role,PROJECT),'действительный LOGIN '+role)
    def denied(sql,params,label):
        try:
            with transaction.atomic(),connection.cursor() as c:
                c.execute(sql,params)
                transaction.set_rollback(True)
        except DatabaseError as e:
            check(getattr(e.__cause__,'sqlstate',None)=='42501',label)
        else:
            raise AssertionError(label)
    def signed_rows(claims):
        marker=scope.set(claims)
        try:
            with transaction.atomic(),connection.execute_wrapper(StatementSigner(connection,uuid.uuid4().hex)),connection.cursor() as c:
                c.execute('SELECT id FROM access_control_syntheticrecord ORDER BY id')
                return {r[0] for r in c.fetchall()}
        finally:
            scope.reset(marker)

    switch('web')
    with connection.cursor() as c:
        c.execute('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolreplication FROM pg_roles WHERE rolname=current_user')
        check(c.fetchone()==(False,False,False,False,False),'runtime без superuser, DDL-ролей и BYPASSRLS')
        c.execute("SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)")
        check(c.fetchone()==(0,),'runtime не владеет таблицами')
        c.execute('SELECT count(*) FROM ownership_user')
        check(c.fetchone()==(0,),'RLS без подписи скрывает пользователей')
    denied('CREATE TABLE public.p1_forbidden(id int)',[],'runtime не создаёт таблицы')
    denied('SELECT secret FROM mw_isolation.key',[],'runtime не читает SQL-ключ')
    denied('UPDATE basework_applicationaccess SET revoked_at=CURRENT_TIMESTAMP',[],'runtime не меняет назначения прямым SQL')
    denied('SELECT public.basework_authorize_admin(%s)',[admin.pk],'административная функция без подписи запрещена')
    try:
        psycopg.connect(host='postgres',port=5432,dbname='postgres',user='mw_beta_web',password=web,connect_timeout=3)
    except psycopg.Error as e:
        check(e.sqlstate=='42501' or 'permission denied for database' in str(e),'runtime не подключается к другой БД кластера')
    else:
        raise AssertionError('Чужая БД доступна')
    with transaction.atomic(),connection.cursor() as c:
        c.execute("SELECT set_config('mw.isolation_payload',%s,true),set_config('mw.isolation_signature',%s,true)",
                  [json.dumps({'kind':'control','user':str(admin.pk)}),'0'*64])
        c.execute('SELECT count(*) FROM ownership_user')
        check(c.fetchone()==(0,),'подмена GUC/подписи не даёт контекст')
    anonymous=Client(enforce_csrf_checks=True)
    check(anonymous.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'анонимный bootstrap закрыт')
    check(anonymous.get('/api/v1/basework/bootstrap',secure=True,HTTP_X_USER_ID=str(admin.pk),HTTP_X_ROLE='admin').status_code==401,'подмена UUID/роли заголовком отвергнута')
    client=Client(enforce_csrf_checks=True)
    check(login(client,user,pw).status_code==302,'настоящий парольный вход runtime-ролью')
    body=client.get('/api/v1/basework/bootstrap',secure=True).json()
    check(body['session']['user']['id']==str(user.pk) and not body['canManageUsers'],'личность получена из проверенной сессии')
    check(body['applications']==[{'id':'faq','access':'allowed','availability':'unavailable'}],'назначение не выдаёт готовность будущего FAQ')
    check(client.get('/auth/basework/users/',secure=True).status_code==403,'обычный аккаунт не управляет пользователями')
    cookie=client.cookies[settings.SESSION_COOKIE_NAME]
    check(cookie['secure'] and cookie['httponly'] and cookie['samesite']=='Strict' and not cookie['domain'],'cookie host-only Secure HttpOnly Strict')
    check(client.get('/api/v1/health/ready',secure=True).status_code==200,'readiness проверяет RLS/ACL и ключ MFA')
    check(client.get('/api/v1/basework/faq/items',secure=True).status_code==404,'предметный FAQ API не попал в платформу')
    check(client.get('/api/v1/basework/rooms/events',secure=True).status_code==404,'предметный Rooms API не попал в платформу')
    switch('migrator')
    session=AccountSession.objects.filter(user=user,level='full',revoked_at__isnull=True).latest('created_at')
    switch('web')
    claims={'kind':'record','user':str(user.pk),'session':str(session.pk),'organization':str(org.pk),
            'cabinet':str(cabinet.pk),'resource':'synthetic_record','action':'view'}
    check(signed_rows(claims)=={row.pk},'подписанный runtime видит только разрешённую строку своего кабинета')
    check(signed_rows({**claims,'user':str(other.pk)})==set(),'подмена пользователя при чужой сессии закрыта')
    check(signed_rows({**claims,'organization':str(org2.pk),'cabinet':str(cabinet2.pk)})==set(),'подмена организации/кабинета закрыта RLS')
    check(signed_rows({**claims,'action':'change'})==set(),'недостаточное действие закрыто RLS')
    partial=Client(enforce_csrf_checks=True)
    check(login(partial,admin,pw).status_code==200,'пароль администратора без TOTP не завершает вход')
    check(partial.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'без завершения TOTP нет bootstrap')
    root=Client(enforce_csrf_checks=True)
    check(login(root,admin,pw,factor).status_code==302,'настоящий TOTP завершает вход администратора')
    check(root.get('/api/v1/basework/bootstrap',secure=True).json()['canManageUsers'],'прежнее административное ограничение сохранено')
    check(client.post('/api/v1/basework/logout',secure=True).status_code==403,'CSRF обязателен при выходе')
    check(client.get('/api/v1/basework/bootstrap',secure=True).status_code==200,'отклонённый выход не отозвал сессию')
    check(post(client,'/api/v1/basework/logout',{}).status_code==200,'подтверждённый выход runtime-ролью')
    check(client.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'отозванная сессия не работает')
    check(login(client,user,pw).status_code==302,'новый вход создаёт новую сессию')
    from basework.services import revoke_application
    switch('migrator')
    started=time.monotonic()
    revoke_application(access.pk)
    switch('web')
    check(client.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'отзыв назначения завершает прежнюю сессию')
    elapsed=round((time.monotonic()-started)*1000,2)
    check(elapsed<60000,'отзыв подтверждён менее 60 секунд')
    switch('migrator')
    ApplicationAccess.objects.create(user=user,application='faq')
    switch('web')
    check(client.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'повторное назначение не оживляет старую сессию')
    recovery=Client(enforce_csrf_checks=True)
    result=post(recovery,'/auth/mfa/recovery/',{'username':admin.username,'password':pw,'code':code})
    check(result.status_code==302,'настоящий одноразовый резервный код принят runtime-ролью')
    check(root.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'восстановление отозвало прежнюю полную сессию')
    check(recovery.get('/api/v1/basework/bootstrap',secure=True).status_code==403,'восстановление даёт только ограниченную сессию')
    repeated=Client(enforce_csrf_checks=True)
    result=post(repeated,'/auth/mfa/recovery/',{'username':admin.username,'password':pw,'code':code})
    check(result.status_code==200 and repeated.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'повтор резервного кода не даёт вход')
    switch('migrator')
    check(RecoveryCode.objects.get(user=admin).used_at is not None,'погашение восстановления сохранено в PostgreSQL')
    check(Authenticator.objects.get(pk=factor.pk).confirmed,'восстановление не отключило MFA')
    with connection.cursor() as c:
        c.execute("SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,r.rolname FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE c.relnamespace='public'::regnamespace AND c.relrowsecurity ORDER BY c.relname")
        policies=c.fetchall()
    report={'project':PROJECT,'passed':len(results),'failed':0,'checks':results,
            'migrations':migrations,'rls_tables':policies,'revoke_ms':elapsed,
            'limitations':['HTTPS-запросы Django Client; браузер и настоящий TLS проверяются отдельно',
                           'Существующая политика MFA сохранена; новая модель П2 не реализована']}
    Path('/run/basework-p1/postgresql-checks.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print(json.dumps({'passed':len(results),'failed':0,'revoke_ms':elapsed},ensure_ascii=False))

if __name__=='__main__':
    main()
