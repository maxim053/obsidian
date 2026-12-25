"""Отдельный прямой запрет записи читателю и прежних обходных адресов приложений."""
from p2_network import Scenario,HTTPS,PORTS


def main():
    s=Scenario('reader-network');client=s.login('employee');unassigned=s.login('unassigned')
    for app in PORTS:
        server,value,_=s.launch(client,app)
        origin=f'https://{app}.basework-p2.localhost:{PORTS[app]}'
        s.check(server.request('/api/p2/read',token=value['token'])[0]==200,'Читатель читает через настоящий backend: '+app)
        s.check(server.request('/api/p2/write',{'text':'Запрещено читателю','record_id':None,'delay_ms':0},
            headers={'Origin':origin},token=value['token'])[0]==403,'Читатель не вызывает запись прямым API: '+app)
        for path in ('/edit','/api/save') if app=='faq' else ('/api/events','/api/register'):
            status,_=server.request(path,{'owner':'forged'},headers={'Origin':origin,'X-Role':'admin','X-User-Id':value['user']['id']})
            s.check(status in (401,403,404),'Прежний адрес и заголовки не обходят новый контур: '+app+' '+path,http=status)
        s.check(HTTPS('https://127.0.0.1:'+str(PORTS[app])).request('/api/p2/read')[0]==401,'Прямое чтение без допуска запрещено: '+app)
        _,attempt=server.request('/api/attempt',{'channel':'x'*32},headers={'Origin':origin})
        status,_=unassigned.post('/api/v1/central/launch',{'app':app,'origin':origin,'attempt':attempt['attempt'],
            'challenge':attempt['challenge'],'channel':'x'*32,'contract':1})
        s.check(status==403,'Настоящий вход без назначения не открывает приложение: '+app)


if __name__=='__main__':main()
