"""Прямые API под настоящим runtime LOGIN; пароли и коды остаются в памяти."""
import json
import secrets
import time
import uuid
from pathlib import Path


def main():
    import django
    django.setup()
    from django.db import connection,transaction,DatabaseError
    from django.test import Client
    from django.conf import settings
    from ownership.models import User
    from account_security.models import Authenticator
    from basework.tests.test_user_admin import login
    from tools.p2_database import verify,RUN
    verify(connection,'mw_beta_migrator')
    fixture=json.loads((RUN/'synthetic-fixture.json').read_text())
    users={key:User.objects.get(pk=v['id']) for key,v in fixture['users'].items()}
    devices={key:Authenticator.objects.get(pk=v['factor_id']) for key,v in fixture['users'].items() if 'factor_id' in v}
    connection.close()
    connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection,'mw_beta_web')
    results=[]
    run_id=uuid.uuid4().hex[:10]
    def check(value,name):
        results.append({'check':name,'status':'PASS' if value else 'FAIL'})
        (RUN/('api-checks-'+run_id+'.json')).write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if value else 'FAIL: ')+name,flush=True)
        if not value:raise AssertionError(name)
    def forbidden(statement):
        try:
            with transaction.atomic(),connection.cursor() as c:c.execute(statement)
        except DatabaseError as e:return e.__cause__.sqlstate=='42501'
        return False
    with connection.cursor() as c:
        c.execute('SELECT count(*) FROM central_profile');check(c.fetchone()==(0,),'RLS скрывает личности без StatementSigner')
    check(forbidden('CREATE TABLE public.p2_denied(id int)'),'runtime не выполняет DDL')
    check(forbidden('UPDATE central_assignment SET active=true'),'runtime не подменяет назначения прямым SQL')
    check(forbidden('SELECT secret FROM mw_isolation.key'),'SQL-ключ недоступен runtime')
    check(forbidden("SELECT central_apply('block','{}',1)"),'SQL-функция без подписанного контекста закрыта')
    clients={}
    for key in ('main','employee','faq-admin','unassigned'):
        client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.1.'+str(len(clients)+1))
        response=login(client,users[key],fixture['users'][key]['password'],devices.get(key))
        check(response.status_code==302,'Парольный вход '+key+(' с TOTP' if key in devices else ' без обязательной MFA'))
        clients[key]=client
    root=clients['main']
    def getstate(client=root):return client.get('/api/v1/central/state',secure=True)
    def post(client,path,value,csrf=True):
        token=client.get('/auth/csrf',secure=True).json()['csrfToken']
        return client.post('/api/v1/central/'+path,json.dumps(value),content_type='application/json',secure=True,
                           HTTP_ORIGIN='https://testserver',**({'HTTP_X_CSRFTOKEN':token} if csrf else {}))
    def change(op,payload,client=root,revision=None):
        if revision is None:revision=getstate(root).json()['revision']
        return post(client,'change',{'operation':op,'payload':payload,'revision':revision})
    state=getstate().json()
    check('users' in state and state['main'],'Панель главного администратора получает серверные данные')
    appstate=getstate(clients['faq-admin']).json()
    check(not appstate['main'] and [a['id'] for a in appstate['applications']]==['faq'],'Прикладной администратор видит только своё приложение')
    check(all(set(u)=={'id','name','username'} for u in appstate['users']) and 'credentials' not in appstate,'Прикладной администратор получает минимум сведений')
    check(getstate(clients['employee']).status_code==403,'Сотрудник не открывает административный API')
    check(clients['unassigned'].get('/api/v1/basework/bootstrap',secure=True).json()['applications']==[],'Без назначений нет доступных приложений')
    check(post(root,'change',{'operation':'sessions','payload':{'user':str(users['employee'].pk)},'revision':state['revision']},csrf=False).status_code==403,'CSRF не обходится административной ролью')
    for op,payload in [('user',{'username':'forbidden','name':'Нельзя'}),('group',{'name':'Нельзя','members':[],'active':True}),
                       ('main_admin',{'user':str(users['faq-admin'].pk),'active':True}),
                       ('app_admin',{'user':str(users['employee'].pk),'application':'faq','active':True}),
                       ('credential_rotate',{'application':'faq','overlap_seconds':60}),
                       ('application',{'application':'rooms','enabled':False,'registration_revision':1})]:
        check(change(op,payload,clients['faq-admin']).status_code==403,'Прямой запрет прикладному администратору: '+op)
    suffix=uuid.uuid4().hex[:8]
    response=change('user',{'username':'p2-api-'+suffix,'name':'Синтетический сотрудник '+suffix})
    check(response.status_code==200,'Создание синтетического аккаунта через API')
    target=response.json()['user']
    roles={r['application_id']+':'+r['code']:r['id'] for r in getstate().json()['roles']}
    assignment={'application':'faq','role':roles['faq:reader'],'user':target,'group':None,'scope_type':'','scope_id':'','active':True}
    response=change('assignment',assignment,clients['faq-admin'])
    check(response.status_code==200,'Прикладной администратор назначает обычную роль существующему сотруднику')
    assignment_id=response.json()['id']
    check(change('assignment',{**assignment,'user':str(users['faq-admin'].pk)},clients['faq-admin']).status_code==403,'Самоназначение прикладного администратора запрещено')
    check(change('assignment',{**assignment,'application':'rooms','role':roles['rooms:reader']},clients['faq-admin']).status_code==403,'Подмена application/role другого приложения запрещена')
    explain={'user':target,'application':'faq','action':'read','resource_type':'','resource_id':''}
    check(post(root,'explain',explain).json()['allowed'],'Итоговое право изменилось на сервере')
    first=getstate().json()['revision']
    check(change('profile',{'user':target,'name':'Новое имя'},revision=first).status_code==200,'Первая административная правка принята')
    check(change('profile',{'user':target,'name':'Устаревшее имя'},revision=first).status_code==409,'Устаревшая версия отвергнута без перезаписи')
    check(next(u['name'] for u in getstate().json()['users'] if u['id']==target)=='Новое имя','Более новая правка сохранена')
    code_response=change('invitation',{'user':target})
    check(code_response.status_code==200,'Приглашение выдано сервером')
    code=code_response.json()['code']
    replacement=change('invitation',{'user':target})
    check(replacement.status_code==200,'Перевыпуск приглашения принят')
    new_code=replacement.json()['code']
    invitation_client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.2.1')
    def accept(value,password):
        token=invitation_client.get('/auth/csrf',secure=True).json()['csrfToken']
        return invitation_client.post('/auth/basework/access',{'username':'p2-api-'+suffix,'code':value,
            'new_password1':password,'new_password2':password,'csrfmiddlewaretoken':token},secure=True,HTTP_ORIGIN='https://testserver')
    password='Zq'+secrets.token_hex(2)
    check(accept(code,password).status_code==400,'Прежний код после перевыпуска не работает')
    check(accept(new_code,password).status_code==200,'Приглашение принимает личный пароль длиной 6')
    check(accept(new_code,password).status_code==400,'Повтор использованного приглашения отвергнут')
    employee=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.2.2')
    from types import SimpleNamespace
    check(login(employee,SimpleNamespace(username='p2-api-'+suffix),password).status_code==302,'Установленный пароль даёт настоящий вход')
    group_ids=[]
    for i in range(2):
        response=change('group',{'name':'П2 группа '+suffix+'-'+str(i),'members':[target],'active':True})
        check(response.status_code==200,'Атомарное создание группы '+str(i+1))
        group_ids.append(response.json()['id'])
        response=change('assignment',{**assignment,'user':None,'group':group_ids[-1]})
        check(response.status_code==200,'Групповое назначение '+str(i+1))
    decision=post(root,'explain',explain).json()
    check(decision['allowed'] and len([s for s in decision['sources'] if s['kind']=='group'])==2,'Учитываются две пересекающиеся группы')
    rule={'application':'faq','user':target,'action':'read','effect':'deny','scope_type':'','scope_id':'','active':True}
    response=change('rule',rule)
    check(response.status_code==200,'Личный запрет сохранён')
    rule_id=response.json()['id']
    decision=post(root,'explain',explain).json()
    check(not decision['allowed'] and decision['reason_code']=='personal_deny','Личный запрет сильнее двух групп и личной роли')
    check(employee.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'Изменение прав завершает прежнюю центральную сессию')
    check(change('rule',{**rule,'id':rule_id,'active':False}).status_code==200,'Явное аудируемое снятие запрета')
    check(employee.get('/api/v1/basework/bootstrap',secure=True).status_code==401,'Повторное разрешение не оживляет прежнюю cookie')
    check(change('main_admin',{'user':target,'active':True}).status_code==403,'Главный статус без подключённой MFA отвергнут')
    (RUN/'api-created.json').write_text(json.dumps({'user':target,'assignment':assignment_id,'groups':group_ids,'rule':rule_id},indent=2))
    print('Итог: '+str(len(results))+' PASS; это API/ПГ, не Chrome',flush=True)


if __name__=='__main__':main()
