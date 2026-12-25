"""Одноразовое синтетическое приглашение для ручного шага Chrome."""
import json
import uuid
from p2_network import Scenario, RUN


def main():
    path=RUN/'browser-invitation.json'
    if path.exists():raise RuntimeError('Приглашение уже подготовлено; повтор остановлен')
    s=Scenario('browser-preparation');root=s.login('main')
    name='p2-chrome-'+uuid.uuid4().hex[:8]
    status,user=root.change('user',{'username':name,'name':'Сотрудник для проверки Chrome П2'})
    s.check(status==200,'Синтетический аккаунт для приглашения Chrome')
    state=root.state()
    for app in ('faq','rooms'):
        role=next(r['id'] for r in state['roles'] if r['application_id']==app and r['code']=='editor')
        status,_=root.change('assignment',{'application':app,'role':role,'user':user['user'],'group':None,
            'scope_type':'','scope_id':'','active':True})
        s.check(status==200,'Явное тестовое назначение '+app)
    status,result=root.change('invitation',{'user':user['user']})
    s.check(status==200,'Одноразовый код подготовлен, секрет только в своём runtime')
    path.write_text(json.dumps({'login':name,'id':user['user'],'code':result['code']},indent=2),encoding='utf-8')


if __name__=='__main__':main()
