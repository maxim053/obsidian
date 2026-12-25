"""Строгая версия v1: настоящий TLS и собственные backend двух приложений."""
import secrets
from tools.p3_network import Scenario, HTTPS, PORTS


def main():
    s=Scenario('p3-app-protocol')
    client=s.login('employee')
    for app,port in PORTS.items():
        server=HTTPS('https://127.0.0.1:'+str(port))
        origin=f'https://{app}.basework-p3.localhost:{port}'
        for label,value in [('null',None),('string','1'),('boolean',True),('float',1.0),('array',[]),('object',{})]:
            channel=secrets.token_urlsafe(24)
            status,attempt=server.request('/api/attempt',{'channel':channel},headers={'Origin':origin})
            assert status==200
            status,code=client.post('/api/v1/central/launch',{'app':app,'origin':origin,'attempt':attempt['attempt'],
                'challenge':attempt['challenge'],'channel':channel,'contract':1})
            assert status==200
            payload={'attempt':attempt['attempt'],'channel':channel,'code':code['code'],'contract':value}
            status,_=server.request('/api/exchange',payload,headers={'Origin':origin})
            # В воспроизведении собираются все исходы, без вывода кода/допуска.
            try:s.check(status==400,app+': отклонён '+label,http=status)
            except AssertionError:pass
            payload['contract']=1
            status,result=server.request('/api/exchange',payload,headers={'Origin':origin})
            try:s.check(status==200,app+': неверный '+label+' не погашает попытку',http=status)
            except AssertionError:pass
            if status==200:
                status,_=server.request('/api/p2/read',token=result['token'])
                s.check(status==200,app+': корректный v1 читает после '+label,http=status)
    if any(row['status']=='FAIL' for row in s.results):raise SystemExit(1)


if __name__=='__main__':main()
