"""Подготовка и измерение синтетических браузерных сценариев, без управления браузером."""
import hashlib
import hmac
import http.cookiejar
import json
import secrets
import struct
import sys
import time
import uuid
from p2_network import HTTPS, Scenario, RUN

PRIVATE=RUN/'browser-scenarios.json'
COOKIES=RUN/'browser-control.cookies'


def save(client):
    jar=http.cookiejar.LWPCookieJar(str(COOKIES))
    for cookie in client.cookies:jar.set_cookie(cookie)
    jar.save(ignore_discard=True,ignore_expires=True)


def main():
    action=sys.argv[1]
    s=Scenario('browser-control-'+action)
    if action=='prepare':
        if PRIVATE.exists():raise RuntimeError('Сценарии уже подготовлены')
        root=s.login('main');value={'users':{},'confirmed_at':time.time()}
        roles={(r['application_id'],r['code']):r['id'] for r in root.state()['roles']}
        for case in ('assignment','group','deny','block','application','logout','renewal'):
            name='p2-browser-'+case+'-'+uuid.uuid4().hex[:6]
            status,new=root.change('user',{'username':name,'name':'П2 Chrome '+case})
            if status!=200:raise AssertionError('Не создан браузерный субъект')
            entry={'id':new['user'],'login':name,'assignments':{}}
            if case=='group':
                p={'name':name,'members':[entry['id']],'active':True}
                status,g=root.change('group',p)
                if status!=200:raise AssertionError('Не создана группа')
                entry['group']={**p,'id':g['id']}
            for app in ('faq','rooms'):
                p={'application':app,'role':roles[app,'editor'],'user':None if case=='group' else entry['id'],
                    'group':entry['group']['id'] if case=='group' else None,'scope_type':'','scope_id':'','active':True}
                status,grant=root.change('assignment',p)
                if status!=200:raise AssertionError('Не создано назначение')
                entry['assignments'][app]={**p,'id':grant['id']}
            status,result=root.change('invitation',{'user':entry['id']})
            if status!=200:raise AssertionError('Не создано приглашение')
            entry['password']='Tq'+secrets.token_hex(8)
            employee=HTTPS()
            status,page=employee.request('/auth/basework/access',{'username':name,'code':result['code'],
                'new_password1':entry['password'],'new_password2':entry['password'],'csrfmiddlewaretoken':employee.csrf()},form=True)
            if status!=200 or 'Пароль установлен' not in page:raise AssertionError('Не подготовлен пароль тестового субъекта')
            value['users'][case]=entry
        PRIVATE.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8');save(root)
        print('PASS: семь синтетических браузерных сценариев, секреты только в runtime')
        return
    value=json.loads(PRIVATE.read_text(encoding='utf-8'))
    root=HTTPS();jar=http.cookiejar.LWPCookieJar(str(COOKIES));jar.load(ignore_discard=True,ignore_expires=True)
    for cookie in jar:root.cookies.set_cookie(cookie)
    if time.time()-value['confirmed_at']>240:
        entry=s.fixture['users']['main'];tick=int(time.time()//30)
        hashed=hmac.new(bytes.fromhex(entry['totp_key']),struct.pack('>Q',tick),hashlib.sha1).digest();offset=hashed[-1]&15
        token=str((struct.unpack('>I',hashed[offset:offset+4])[0]&0x7fffffff)%1000000).zfill(6)
        status,page=root.request('/auth/security/confirm/',{'password':entry['password'],'token':token,'csrfmiddlewaretoken':root.csrf()},form=True)
        if status!=200 or 'Повторное подтверждение' in page:raise AssertionError('Подтверждение управляющего администратора не выполнено')
        value['confirmed_at']=time.time();PRIVATE.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8');save(root)
    case=sys.argv[2];entry=value['users'][case]
    started_ms=int(time.time()*1000)
    if action=='restore':
        op='application';payload={'application':'faq','enabled':True,'registration_revision':next(a['revision'] for a in root.state()['applications'] if a['id']=='faq')}
    elif case=='assignment':op='assignment';payload={**entry['assignments']['faq'],'active':False}
    elif case=='group':op='group';payload={**entry['group'],'members':[]}
    elif case=='deny':op='rule';payload={'application':'faq','user':entry['id'],'action':'read','effect':'deny','scope_type':'','scope_id':'','active':True}
    elif case=='block':op='block';payload={'user':entry['id'],'active':False}
    elif case=='application':op='application';payload={'application':'faq','enabled':False,'registration_revision':next(a['revision'] for a in root.state()['applications'] if a['id']=='faq')}
    else:op='sessions';payload={'user':entry['id']}
    status,result=root.change(op,payload)
    proof={'case':case,'action':action,'started_ms':started_ms,'completed_ms':int(time.time()*1000),'status':status,'revision':result.get('revision')}
    (RUN/('browser-'+action+'-'+case+'.json')).write_text(json.dumps(proof,indent=2),encoding='utf-8')
    print(json.dumps(proof));
    if status!=200:raise AssertionError('Изменение не подтверждено')


if __name__=='__main__':main()
