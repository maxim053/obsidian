"""Настоящие HTTPS-проверки черновиков только в новом синтетическом П3."""
import hashlib
import json
import sqlite3
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tools.p3_network import Scenario,HTTPS,ROOT,PORTS


def main():
    s=Scenario('drafts-https')
    editor=s.login('other');second_browser=s.login('other');other=s.login('employee');reader=s.login('reader')
    for app,port in PORTS.items():
        server,grant,_=s.launch(editor,app)
        origin=f'https://{app}.basework-p3.localhost:{port}'
        def call(kind,p,token=grant['token']):
            return server.request('/api/draft/'+kind,p,headers={'Origin':origin},token=token)
        database=ROOT.parent/('basework-faq/runtime/p3/identity.sqlite3' if app=='faq' else 'basework-rooms/runtime/p3/data/rooms.db')
        if app=='rooms':
            # Путь берём из собственного активного SQLite, без чтения соседних данных.
            matches=list((ROOT.parent/'basework-rooms/runtime/p3/data').glob('*.sqlite3'))
            if matches:database=matches[0]
        with closing(sqlite3.connect(database)) as db:
            raw=db.execute('SELECT claims FROM central_tokens WHERE token_hash=?',(hashlib.sha256(grant['token'].encode()).hexdigest(),)).fetchone()
            claims=json.loads(raw[0])
        key=(claims['sub'],claims['browser_scope'],'/draft')
        s.check(len(key[1])==64,'Сервер передал отдельную область браузера: '+app)
        status,value=call('read',{'path':'/draft'})
        s.check(status==200 and value['draft'] is None,'Новый черновик пуст: '+app)
        payload={'path':'/draft','revision':0,'schema':1,'objectRevision':value['objectRevision'],'operation':str(uuid.uuid4()),'values':{'title':'Синтетический заголовок','note':'Приватный тестовый текст','when':'03.11.2026 14:30'}}
        status,first=call('save',payload)
        s.check(status==200 and first['revision']==1 and 6.99*86400<first['expires']-time.time()<=7*86400,'Сохранение и TTL 7 дней: '+app)
        status,repeat=call('save',payload)
        s.check(status==200 and repeat==first,'Повтор того же operation_id возвращает квитанцию: '+app)
        status,receipt=call('status',{'path':'/draft','operation':payload['operation']})
        s.check(status==200 and receipt['status']=='committed' and receipt['result']==first,'Сверка неизвестного исхода по квитанции: '+app)
        s.check(call('save',{**payload,'values':{**payload['values'],'title':'Подмена'}})[0]==409,'Operation_id нельзя повторить с иным содержимым: '+app)
        s.check(call('save',{**payload,'operation':str(uuid.uuid4())})[0]==409,'Устаревшая revision не перезаписывает черновик: '+app)
        s.check(call('read',{'path':'/record/demo'})[1]['draft'] is None,'Изоляция разных маршрутов: '+app)
        for name,client in [('другой UUID',other),('другой браузер',second_browser)]:
            _,g,_=s.launch(client,app)
            st,v=call('read',{'path':'/draft'},g['token'])
            s.check(st==200 and v['draft'] is None,'Чужой черновик не раскрыт ('+name+'): '+app)
        _,read_grant,_=s.launch(reader,app)
        s.check(call('read',{'path':'/draft'},read_grant['token'])[0]==403,'read без edit/create не читает черновик: '+app)
        _,read_grant,_=s.launch(reader,app)
        s.check(call('save',payload,read_grant['token'])[0]==403,'read без edit/create не пишет черновик: '+app)
        _,renewed,_=s.launch(editor,app)
        status,reopened=call('read',{'path':'/draft'},renewed['token'])
        s.check(status==200 and reopened['draft']['values']==payload['values'],'Повторное открытие сохраняет UUID и область: '+app)
        for field in ('sub','owner','browser_scope','role'):
            s.check(call('read',{'path':'/draft',field:'подмена'})[0]==400,'Браузер не задаёт '+field+': '+app)
        s.check(call('read',{'path':'/../draft'})[0]==404,'Неверный маршрут закрыт: '+app)
        s.check(call('save',{**payload,'revision':True})[0]==400,'Boolean не считается revision: '+app)
        s.check(call('save',{**payload,'schema':2})[0]==409,'Неизвестная схема записи закрыта: '+app)
        contenders=[{**payload,'revision':1,'operation':str(uuid.uuid4()),'values':{**payload['values'],'title':'Конкурент '+str(i)}} for i in range(2)]
        with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(lambda p:call('save',p),contenders))
        s.check(sorted(r[0] for r in results)==[200,409],'Две вкладки: одна фиксация, один конфликт: '+app)
        winner=next(p for p,r in zip(contenders,results) if r[0]==200)
        s.check(call('read',{'path':'/draft'})[1]['draft']['values']==winner['values'],'Новая правка не потеряна: '+app)
        with closing(sqlite3.connect(database)) as db,db:
            db.execute('UPDATE embed_drafts SET schema_major=9 WHERE subject=? AND browser=? AND route=?',key)
        s.check(call('read',{'path':'/draft'})[0]==409,'Неизвестная сохранённая схема не отображается: '+app)
        s.check(call('save',{**payload,'revision':2,'operation':str(uuid.uuid4())})[0]==409,'Неизвестная схема не затирается: '+app)
        with closing(sqlite3.connect(database)) as db,db:
            raw=db.execute('SELECT body FROM embed_drafts WHERE subject=? AND browser=? AND route=?',key).fetchone()[0]
            s.check(json.loads(raw)==winner['values'],'Исходный текст несовместимого черновика сохранён: '+app)
            legacy={**winner['values'],'when':'2026-11-03T14:30:00'}
            db.execute('UPDATE embed_drafts SET schema_major=0,body=? WHERE subject=? AND browser=? AND route=?',(json.dumps(legacy),*key))
        status,converted=call('read',{'path':'/draft'})
        s.check(status==200 and converted['converted'] and converted['draft']['values']['when']=='03.11.2026 14:30','Совместимое преобразование старой даты: '+app)
        with closing(sqlite3.connect(database)) as db,db:
            s.check(json.loads(db.execute('SELECT body FROM embed_drafts WHERE subject=? AND browser=? AND route=?',key).fetchone()[0])==legacy,'Чтение не переписывает исходник старой схемы: '+app)
            db.execute('UPDATE embed_drafts SET object_revision=999 WHERE subject=? AND browser=? AND route=?',key)
        s.check(call('read',{'path':'/draft'})[0]==409,'Изменённый объект блокирует восстановление: '+app)
        with closing(sqlite3.connect(database)) as db,db:
            db.execute('UPDATE embed_drafts SET object_revision=1,expires=? WHERE subject=? AND browser=? AND route=?',(time.time()-1,*key))
        status,expired=call('read',{'path':'/draft'})
        s.check(status==200 and expired['expired'] and expired['draft'] is None,'Истёкший черновик не восстанавливается: '+app)
        status,new=call('save',{**payload,'operation':str(uuid.uuid4())})
        s.check(status==200 and new['revision']==3,'После TTL создаётся новая версия без потери старой: '+app)
        remove={k:v for k,v in payload.items() if k!='values'};remove.update(revision=3,operation=str(uuid.uuid4()))
        st,removed=call('remove',remove)
        s.check(st==200 and removed['removed'] and call('read',{'path':'/draft'})[1]['draft'] is None,'Ручное удаление скрывает черновик: '+app)
        with closing(sqlite3.connect(database)) as db:
            row=db.execute('SELECT deleted,body FROM embed_drafts WHERE subject=? AND browser=? AND route=?',key).fetchone()
            s.check(row[0]==1 and json.loads(row[1])==payload['values'] and db.execute('SELECT count(*) FROM embed_draft_history WHERE subject=? AND browser=? AND route=?',key).fetchone()[0]>=3,'Возврат сохраняет tombstone, текст и историю: '+app)
        s.check(call('remove',remove)==(st,removed),'Удаление также идемпотентно: '+app)
    print('PASS: всего '+str(len(s.results))+' проверок настоящих backend')


if __name__=='__main__':main()
