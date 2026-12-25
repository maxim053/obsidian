"""Новый каталог не продлевает idle; activity меняет только действующую собственную сессию."""
import json
import secrets
import uuid
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch
from tools.p3_database import RUN,verify


def main():
    import django
    django.setup()
    from django.conf import settings
    from django.db import connection,transaction
    from django.test import Client
    from ownership.models import User
    from central.models import Profile,Assignment,Role
    from account_security.models import AccountSession
    from account_security.services import state_for
    from basework.tests.test_user_admin import login
    from data_isolation.context import scope,StatementSigner
    verify(connection,'mw_beta_migrator')
    password=secrets.token_urlsafe(24);user=User.objects.create_user('p3-idle-'+uuid.uuid4().hex[:8],password)
    Profile.objects.create(user=user,display_name='П3 активность');state_for(user)
    Assignment.objects.create(user=user,role=Role.objects.get(application_id='faq',code='reader'))
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    identity=verify(connection,'mw_beta_web');results=[]
    def check(ok,name):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL'})
        (RUN/'idle-checks.json').write_text(json.dumps({'runtime':identity,'checks':results},ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    def snapshot():
        token=scope.set({'kind':'control'})
        try:
            with transaction.atomic(),connection.execute_wrapper(StatementSigner(connection,uuid.uuid4().hex)):
                return AccountSession.objects.filter(user=user).values('id','last_seen','created_at').get()
        finally:scope.reset(token)
    client=Client(enforce_csrf_checks=True)
    check(login(client,user,password).status_code==302,'Настоящий парольный вход обычного синтетического пользователя')
    before=snapshot()
    for _ in range(3):check(client.get('/api/v1/central/shell',secure=True).status_code==200,'Каталог отдаёт разрешённый результат')
    check(snapshot()==before,'Фоновый каталог не продлил last_seen и не создал новую сессию')
    token=client.get('/auth/csrf',secure=True).json()['csrfToken']
    check(client.post('/api/v1/central/activity','{}',content_type='application/json',secure=True,HTTP_ORIGIN='https://testserver').status_code==403,'Без CSRF активность отвергнута')
    check(snapshot()==before,'Отказ CSRF не продлевает idle')
    def post(p):return client.post('/api/v1/central/activity',json.dumps(p),content_type='application/json',secure=True,HTTP_ORIGIN='https://testserver',HTTP_X_CSRFTOKEN=token)
    check(post({'user':str(user.pk)}).status_code==400,'UUID нельзя передать в activity')
    check(snapshot()==before,'Неверное тело не продлевает idle')
    check(client.get('/api/v1/central/activity',secure=True).status_code==405 and snapshot()==before,'GET не считается активностью')
    check(post({}).status_code==200,'Явное действие с CSRF принято')
    after=snapshot();check(after['id']==before['id'] and after['created_at']==before['created_at'] and after['last_seen']>before['last_seen'],'Продлён только idle, абсолютный срок и UUID сессии сохранены')
    with patch('account_security.services.timezone.now',return_value=after['last_seen']+timedelta(seconds=settings.SECURITY_IDLE_SECONDS+1)):
        check(client.get('/api/v1/central/shell',secure=True).status_code==401,'Истёкший idle закрывает новый каталог')
        check(post({}).status_code==403,'Activity не оживляет истёкшую сессию')
    check(snapshot()==after,'Истёкшая сессия не была продлена')


if __name__=='__main__':main()
