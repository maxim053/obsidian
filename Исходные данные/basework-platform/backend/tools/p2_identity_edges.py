"""Совпадение имени, ограниченная область чтения и закрытый прежний вход приложений."""
import http.cookiejar
import json
import secrets
import sqlite3
import time
import uuid
from p2_network import Scenario, HTTPS, ROOT, RUN, PORTS


def main():
    s=Scenario('identity-edges');root=HTTPS()
    jar=http.cookiejar.LWPCookieJar(str(RUN/'browser-control.cookies'));jar.load(ignore_discard=True,ignore_expires=True)
    for cookie in jar:root.cookies.set_cookie(cookie)
    name='Одинаковое синтетическое имя '+uuid.uuid4().hex[:8]
    login='p2-identity-'+uuid.uuid4().hex[:8]
    status,user=root.change('user',{'username':login,'name':name})
    s.check(status==200,'Создан новый UUID для проверки одинакового имени')
    identifier=user['user'];reader=next(r['id'] for r in root.state()['roles'] if r['application_id']=='faq' and r['code']=='reader')
    for app in PORTS:
        roles=root.state()['roles'];role=next(r['id'] for r in roles if r['application_id']==app and r['code']=='reader')
        if app=='faq':
            s.check(root.change('rule',{'application':app,'user':identifier,'action':'open','effect':'allow','scope_type':'','scope_id':'','active':True})[0]==200,'Явное открытие FAQ')
        s.check(root.change('assignment',{'application':app,'role':role,'user':identifier,'group':None,
            'scope_type':'document' if app=='faq' else '', 'scope_id':'faq' if app=='faq' else '', 'active':True})[0]==200,'Назначение для проверки: '+app)
    status,inv=root.change('invitation',{'user':identifier});s.check(status==200,'Приглашение нового UUID')
    client=HTTPS();password='Jk'+secrets.token_hex(8)
    status,page=client.request('/auth/basework/access',{'username':login,'code':inv['code'],
        'new_password1':password,'new_password2':password,'csrfmiddlewaretoken':client.csrf()},form=True)
    s.check(status==200 and 'Пароль установлен' in page,'Тестовый пароль установлен штатно')
    legacy={}
    for app,path in [('faq',ROOT.parent/'basework-faq/runtime/p2/identity.sqlite3'),('rooms',ROOT.parent/'basework-rooms/runtime/p2/data/rooms.sqlite3')]:
        old_id=uuid.uuid4().hex;legacy[app]=old_id
        with sqlite3.connect(path) as db:
            if app=='rooms':
                db.execute('INSERT INTO users(id,login,name,password_hash,role,active,must_change) VALUES(?,?,?,?,?,1,0)',
                    (old_id,'p2-legacy-'+old_id,name,'!synthetic-no-password','employee'))
            else:db.execute('INSERT INTO central_identities(subject,internal_id,name) VALUES(?,?,?)',(str(uuid.uuid4()),old_id,name))
    client.login({'login':login,'password':password})
    for app in PORTS:
        server,value,_=s.launch(client,app)
        s.check(value['internalId']!=legacy[app] and value['user']['id']==identifier,'Одинаковое имя не связывает с прежним профилем: '+app)
        status,data=server.request('/api/p2/read',token=value['token'])
        s.check(status==200,'Backend проверяет актуальное чтение'+(' конкретного документа' if app=='faq' else '')+': '+app)
        s.check(server.request('/api/login',{'login':'unused','password':'unused'},headers={'Origin':f'https://{app}.basework-p2.localhost:{PORTS[app]}'})[0]==401,'Прежний отдельный парольный вход закрыт: '+app)
    print('Итог: '+str(len(s.results))+' проверок личности',flush=True)


if __name__=='__main__':main()
