"""Только свои синтетические UI-сценарии: управление реальными backend, без браузерного обхода."""
import http.cookiejar
import json
import shutil
import sys
import time
from tools.p3_network import HTTPS,Scenario,RUN,ROOT


def root_client(s):
    path=RUN/'control.cookies'
    client=HTTPS()
    if path.exists():
        jar=http.cookiejar.LWPCookieJar(str(path));jar.load(ignore_discard=True,ignore_expires=True)
        for cookie in jar:client.cookies.set_cookie(cookie)
        if client.request('/api/v1/central/state')[0]==200:return client
    client=s.login('main')
    jar=http.cookiejar.LWPCookieJar(str(path))
    for cookie in client.cookies:jar.set_cookie(cookie)
    jar.save(ignore_discard=True,ignore_expires=True)
    return client


def main():
    action=sys.argv[1];s=Scenario('control-'+action)
    if action=='release':
        app,mode=sys.argv[2:4]
        if app not in {'faq','rooms'} or mode not in {'normal','error','slow','incompatible'}:raise ValueError('Неизвестный сценарий')
        run=ROOT.parent/('basework-faq' if app=='faq' else 'basework-rooms')/'runtime/p3'
        if json.loads((run/'instance.json').read_text())!={'project':'basework-p3-20261103','application':app,'synthetic_only':True}:raise ValueError('Не тот экземпляр')
        path=run/'release.json';value=json.loads(path.read_text());backup=run/('release-'+str(time.time_ns())+'.bak');shutil.copy2(path,backup)
        value.update(mode='normal' if mode=='incompatible' else mode,contract=2 if mode=='incompatible' else 1)
        path.write_text(json.dumps(value),encoding='utf-8');s.check(True,'Синтетический выпуск '+app+': '+mode);return
    root=root_client(s);who=sys.argv[2] if len(sys.argv)>2 else 'employee'
    if who not in s.fixture['users']:raise ValueError('Только синтетический субъект П3')
    user=s.fixture['users'][who]['id']
    private=RUN/'control-state.json';state=json.loads(private.read_text()) if private.exists() else {}
    start=int(time.time()*1000)
    if action=='deny':op='rule';payload={'application':'faq','user':user,'action':'open','effect':'deny','scope_type':'','scope_id':'','active':True}
    elif action=='allow':op='rule';payload={**state[who]['payload'],'id':state[who]['id'],'active':False}
    elif action in {'block','unblock'}:op='block';payload={'user':user,'active':action=='unblock'}
    elif action=='logout':op='sessions';payload={'user':user}
    elif action in {'disable','enable'}:op='application';payload={'application':'faq','enabled':action=='enable','registration_revision':next(a['revision'] for a in root.state()['applications'] if a['id']=='faq')}
    elif action=='activate':
        prepared=json.loads((RUN/'update-manifest.json').read_text())
        op='activate';payload={'application':'faq',**prepared,'registration_revision':next(a['revision'] for a in root.state()['applications'] if a['id']=='faq'),'enabled':True}
    else:raise ValueError('Неизвестная команда')
    status,result=root.change(op,payload)
    proof={'action':action,'user':who,'started_ms':start,'completed_ms':int(time.time()*1000),'status':status}
    (RUN/('control-'+action+'-latest.json')).write_text(json.dumps(proof),encoding='utf-8')
    s.check(status==200,'Подтверждено сервером: '+action,**proof)
    if action=='deny':state[who]={'id':result['id'],'payload':payload};private.write_text(json.dumps(state),encoding='utf-8')
    if action=='activate':
        path=ROOT.parent/'basework-faq/runtime/p3/release.json';shutil.copy2(path,path.with_name('release-'+str(time.time_ns())+'.bak'))
        path.write_text(json.dumps({'version':'1.1.0','contract':1,'mode':'normal'}),encoding='utf-8')
    print(json.dumps(proof))


if __name__=='__main__':main()
