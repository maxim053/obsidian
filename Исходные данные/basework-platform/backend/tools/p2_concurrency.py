"""Конкурентные API-запросы с отдельными runtime-соединениями PostgreSQL."""
import json
import os
import sys
import time
import secrets
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier


def main():
    import django
    django.setup()
    from django.db import connection,connections
    from django.test import Client
    from basework.tests.test_user_admin import login
    from ownership.models import User
    from account_security.models import Authenticator
    from tools.p2_database import verify,RUN
    if os.environ['BASEWORK_P2_INSTANCE']!='upgrade':raise RuntimeError('Только upgrade')
    verify(connection,'mw_beta_migrator')
    fixture=json.loads((RUN/'transition-private.json').read_text(encoding='utf-8'))['users']
    users={k:User.objects.get(pk=e['id']) for k,e in fixture.items()}
    devices={k:Authenticator.objects.get(pk=e['factor_id']) for k,e in fixture.items() if 'factor_id' in e}
    connection.close();connection.settings_dict.update(USER='mw_beta_web',PASSWORD=Path('/run/secrets/db_web_password').read_text().strip())
    verify(connection,'mw_beta_web')
    results=[]
    def check(ok,name,**values):
        results.append({'check':name,'status':'PASS' if ok else 'FAIL',**values})
        (RUN/('concurrency-'+run_id+'.json')).write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)
    run_id=uuid.uuid4().hex[:8]
    clients={}
    for i,key in enumerate(('main','reserve')):
        client=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.6.'+str(i+1))
        check(login(client,users[key],fixture[key]['password'],devices[key]).status_code==302,'Вход администратора '+key)
        devices[key].last_t=max(int(time.time()//30),devices[key].last_t+1)
        clients[key]=client
    root=clients['main']
    def state(client=root):
        response=client.get('/api/v1/central/state',secure=True)
        if response.status_code!=200:raise AssertionError('state '+str(response.status_code))
        return response.json()
    def post(client,op,payload,rev):
        token=client.get('/auth/csrf',secure=True).json()['csrfToken']
        return client.post('/api/v1/central/change',json.dumps({'operation':op,'payload':payload,'revision':rev}),
            content_type='application/json',secure=True,HTTP_ORIGIN='https://testserver',HTTP_X_CSRFTOKEN=token)
    def change(op,payload,client=root):return post(client,op,payload,state(client)['revision'])
    def race(items,revision):
        gate=Barrier(len(items))
        def one(item):
            base,op,payload=item
            client=Client(enforce_csrf_checks=True)
            for key,value in base.cookies.items():client.cookies[key]=value.value
            verify(connection,'mw_beta_web')
            gate.wait(timeout=10)
            try:
                response=post(client,op,payload,revision)
                return response.status_code,response.json()
            finally:connections.close_all()
        with ThreadPoolExecutor(max_workers=len(items)) as pool:return list(pool.map(one,items))
    active=root
    if '--roles-only' not in sys.argv:
        employee,voluntary=fixture['employee']['id'],fixture['voluntary']['id']
        initial={'name':'П2 конкурентная '+run_id,'members':[employee],'active':True}
        response=change('group',initial);check(response.status_code==200,'Исходная группа')
        group={**initial,'id':response.json()['id']}
        revision=state()['revision']
        results_race=race([(root,'group',{**group,'members':[employee,voluntary]}),
                           (clients['reserve'],'group',{**group,'members':[]})],revision)
        check(sorted(r[0] for r in results_race)==[200,409],'Гонка состава группы: один успех, один конфликт',statuses=[r[0] for r in results_race])
        actual=next(g for g in state()['groups'] if g['id']==group['id'])
        check(actual['members']==([employee,voluntary] if results_race[0][0]==200 else []) or
            set(actual['members'])==({employee,voluntary} if results_race[0][0]==200 else set()),'Новая работа другого администратора сохранена')
        before=state()
        response=change('group',{**group,'members':[employee,str(uuid.uuid4())]})
        after=state()
        check(response.status_code==400 and after['revision']==before['revision']
            and next(g for g in after['groups'] if g['id']==group['id'])==actual,'Неверный состав не сохраняется частично')
        role={'application':'faq','code':'race_'+run_id,'name':'Конкурентная роль','actions':['open','read'],'active':True}
        response=change('role',role);check(response.status_code==200,'Создана явная обычная роль')
        role['id']=response.json()['id']
        outcome=race([(root,'role',{**role,'name':'Версия А'}),(clients['reserve'],'role',{**role,'name':'Версия Б'})],state()['revision'])
        check(sorted(r[0] for r in outcome)==[200,409],'Гонка роли: CAS без потери действий')
        chosen=next(r for r in state()['roles'] if r['id']==role['id'])
        check(chosen['name']==('Версия А' if outcome[0][0]==200 else 'Версия Б') and chosen['actions']==['open','read'],'Сохранена победившая версия роли')
        assignment={'application':'faq','role':role['id'],'user':employee,'group':None,'scope_type':'','scope_id':'','active':True}
        response=change('assignment',assignment);check(response.status_code==200,'Исходное назначение')
        assignment['id']=response.json()['id']
        outcome=race([(root,'assignment',{**assignment,'active':False}),(clients['reserve'],'assignment',{**assignment,'active':True})],state()['revision'])
        check(sorted(r[0] for r in outcome)==[200,409],'Гонка назначения: один атомарный исход')
        check(next(a for a in state()['assignments'] if a['id']==assignment['id'])['active']==(outcome[1][0]==200),'Итог назначения соответствует победившей правке')
        outcome=race([(clients[key],'block',{'user':fixture[key]['id'],'active':False}) for key in ('main','reserve')],state()['revision'])
        check(sorted(r[0] for r in outcome)==[200,409],'Одновременная блокировка двух главных не оставляет ноль',statuses=[r[0] for r in outcome])
        blocked='main' if outcome[0][0]==200 else 'reserve';survivor='reserve' if blocked=='main' else 'main'
        active=clients[survivor]
        current=state(active)
        check(len([u for u in current['users'] if u['main_admin'] and u['active']])==1,'Сохранился ровно один действующий главный')
        for op,payload in [('block',{'user':fixture[survivor]['id'],'active':False}),
                           ('main_admin',{'user':fixture[survivor]['id'],'active':False}),
                           ('rule',{'application':'basework','user':fixture[survivor]['id'],'action':'users.manage',
                                    'effect':'deny','scope_type':'','scope_id':'','active':True})]:
            response=change(op,payload,active)
            check(response.status_code==409 and response.json()['error']=='central_last_administrator',
                  'Последний действующий главный защищён: '+op)
        check(change('block',{'user':fixture[blocked]['id'],'active':True},active).status_code==200,'Разрешённый возврат второго синтетического администратора')
        # Снятие роли также проверяется конкурирующими запросами с двумя отдельными сессиями.
        restored=Client(enforce_csrf_checks=True,REMOTE_ADDR='127.0.7.1')
        check(login(restored,users[blocked],fixture[blocked]['password'],devices[blocked]).status_code==302,'Второй администратор вошёл заново после разблокировки')
        clients[blocked]=restored
    outcome=race([(clients[key],'main_admin',{'user':fixture[key]['id'],'active':False}) for key in ('main','reserve')],state(active)['revision'])
    check(sorted(r[0] for r in outcome)==[200,409],'Одновременное снятие двух главных защищено',statuses=[r[0] for r in outcome])
    removed='main' if outcome[0][0]==200 else 'reserve';survivor='reserve' if removed=='main' else 'main'
    check(change('main_admin',{'user':fixture[survivor]['id'],'active':False},clients[survivor]).status_code==409,'Повторное снятие последнего после гонки отвергнуто')
    response=change('main_admin',{'user':fixture[removed]['id'],'active':True},clients[survivor])
    check(response.status_code==200,'Восстановлен второй главный без снятия его MFA')
    print('Итог: '+str(len(results))+' проверок конкуренции',flush=True)


if __name__=='__main__':main()
