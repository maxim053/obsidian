"""Отзыв перед фиксацией настоящей SQLite-записи; HTTP-ответы центра не имитируются."""
import json
import secrets
import sqlite3
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from tools.p3_network import Scenario,HTTPS,ROOT
from tools.p3_control import root_client


def main():
    s=Scenario('draft-revocation');root=root_client(s)
    state=root.state();role=next(r['id'] for r in state['roles'] if r['application_id']=='faq' and r['code']=='editor')
    for case in ('assignment','group','role','deny','block','logout'):
        login='p3-revoke-'+uuid.uuid4().hex[:10];password=secrets.token_urlsafe(20)
        status,user=root.change('user',{'username':login,'name':'П3 отзыв '+case});s.check(status==200,'Создан синтетический субъект: '+case)
        uid=user['user'];entry={'id':uid,'login':login,'password':password}
        group=None;role_id=role;custom=None
        if case=='group':
            custom={'name':login,'members':[uid],'active':True};st,v=root.change('group',custom);s.check(st==200,'Создана группа для отзыва');group=v['id'];custom['id']=group
        if case=='role':
            custom={'application':'faq','code':'r_'+uuid.uuid4().hex[:10],'name':'П3 роль','actions':['open','read','edit'],'active':True}
            st,v=root.change('role',custom);s.check(st==200,'Создана отдельная роль для отзыва');role_id=v['id'];custom['id']=role_id
        assignment={'application':'faq','user':None if group else uid,'group':group,'role':role_id,'scope_type':'','scope_id':'','active':True}
        st,v=root.change('assignment',assignment);s.check(st==200,'Явное назначение: '+case);assignment['id']=v['id']
        st,inv=root.change('invitation',{'user':uid});s.check(st==200,'Приглашение синтетического субъекта: '+case)
        client=HTTPS();st,page=client.request('/auth/basework/access',{'username':login,'code':inv['code'],'new_password1':password,'new_password2':password,'csrfmiddlewaretoken':client.csrf()},form=True)
        s.check(st==200 and 'Пароль установлен' in page,'Настоящая установка синтетического пароля через API: '+case)
        client.login(entry);server,grant,_=s.launch(client,'faq')
        payload={'path':'/record/demo','revision':0,'schema':1,'objectRevision':1,'operation':str(uuid.uuid4()),'values':{'title':'Не должна сохраниться','when':'','note':case}}
        def save():return server.request('/api/draft/save',payload,headers={'Origin':'https://faq.basework-p3.localhost:18920'},token=grant['token'])
        with closing(sqlite3.connect(ROOT.parent/'basework-faq/runtime/p3/identity.sqlite3',timeout=5)) as lock:
            lock.execute('BEGIN IMMEDIATE')
            with ThreadPoolExecutor(max_workers=1) as pool:
                future=pool.submit(save);time.sleep(.7)
                s.check(not future.done(),'Запись ожидает SQLite-фиксации: '+case)
                if case=='assignment':op='assignment';p={**assignment,'active':False}
                elif case=='group':op='group';p={**custom,'members':[]}
                elif case=='role':op='role';p={**custom,'actions':['open','read']}
                elif case=='deny':op='rule';p={'application':'faq','user':uid,'action':'edit','effect':'deny','scope_type':'','scope_id':'','active':True}
                elif case=='block':op='block';p={'user':uid,'active':False}
                else:op='sessions';p={'user':uid}
                started=time.monotonic();st,result=root.change(op,p)
                s.check(st==200,'Отзыв подтверждён центром: '+case)
                s.check(not future.done(),'Операция удерживалась до отзыва: '+case)
                lock.rollback();status,response=future.result(timeout=6);elapsed=round((time.monotonic()-started)*1000,2)
                s.check(status==403 and elapsed<60000,'Повторная проверка перед фиксацией запрещает запись: '+case,elapsed_ms=elapsed)
            s.check(lock.execute('SELECT count(*) FROM embed_drafts WHERE subject=?',(uid,)).fetchone()[0]==0,'После отзыва нет частичной записи: '+case)
        # Повторное разрешение не оживляет прежнюю центральную сессию и старый допуск.
        if case=='assignment':st,_=root.change('assignment',assignment)
        elif case=='group':st,_=root.change('group',custom)
        elif case=='role':st,_=root.change('role',custom)
        elif case=='deny':st,_=root.change('rule',{**p,'id':result['id'],'active':False})
        elif case=='block':st,_=root.change('block',{'user':uid,'active':True})
        else:st=200
        s.check(st==200 and save()[0] in (401,403),'Старый допуск не ожил после разрешения: '+case)
    print('PASS: '+str(len(s.results))+' проверок отзыва черновиков')


if __name__=='__main__':main()
