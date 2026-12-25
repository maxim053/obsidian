"""Настоящий локальный HTTPS: только собственные синтетические личности и серверы П3."""
import hashlib
import hmac
import http.cookiejar
import json
import secrets
import ssl
import struct
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPSHandler, HTTPCookieProcessor, Request, build_opener

from config.server_guard import read_manifest
RUN = Path('/run/basework-server')
MARKER = read_manifest()
if MARKER['deployment'] != 'stage':
    raise RuntimeError('Проверки только в синтетическом серверном П7')
ORIGINS = MARKER['origins']
ISSUER = ORIGINS['central']
CENTER = 'https://central:8443'
PORTS = {'faq':8443, 'rooms':8443}


class HTTPS:
    def __init__(self, origin=CENTER):
        self.origin = origin
        self.cookies = http.cookiejar.CookieJar()
        self.opener = build_opener(HTTPSHandler(context=ssl.create_default_context(cafile=str(RUN/'tls/server.pem'))),
                                  HTTPCookieProcessor(self.cookies))

    def request(self, path, payload=None, *, form=False, headers=None, token=None, timeout=25, empty=False):
        extra = {} if headers is None else dict(headers)
        public = ORIGINS['central' if self.origin == CENTER else self.origin.split('//')[1].split(':')[0]]
        extra.setdefault('Host', public.removeprefix('https://'))
        data = None
        if payload is not None:
            extra.setdefault('Content-Type','application/x-www-form-urlencoded' if form else 'application/json')
            extra.setdefault('Origin',public)
            data = (urlencode(payload) if form else json.dumps(payload)).encode()
        if empty:
            data=b'';extra.setdefault('Origin',public)
        if token:extra['Authorization']='Bearer '+token
        request=Request(self.origin+path,data=data,headers=extra)
        try:response=self.opener.open(request,timeout=timeout)
        except HTTPError as error:response=error
        with response:
            raw=response.read()
            result=json.loads(raw) if response.headers.get_content_type()=='application/json' else raw.decode('utf-8')
            return response.status,result

    def csrf(self):
        status,p=self.request('/auth/csrf')
        if status!=200:raise AssertionError('Не получен CSRF')
        return p['csrfToken']

    def post(self,path,payload):
        return self.request(path,payload,headers={'X-CSRFToken':self.csrf()})

    def login(self,entry):
        self.request('/auth/basework/login')
        status,p=self.request('/auth/basework/login',{'base_work_login-current_step':'auth',
            'auth-username':entry['login'],'auth-password':entry['password'],'csrfmiddlewaretoken':self.csrf()},form=True)
        if 'totp_key' in entry:
            tick=int(time.time()//30)
            value=hmac.new(bytes.fromhex(entry['totp_key']),struct.pack('>Q',tick),hashlib.sha1).digest()
            offset=value[-1]&15
            code=str((struct.unpack('>I',value[offset:offset+4])[0]&0x7fffffff)%1000000).zfill(6)
            status,p=self.request('/auth/basework/login',{'base_work_login-current_step':'token',
                'token-otp_token':code,'csrfmiddlewaretoken':self.csrf()},form=True)
        status,p=self.request('/api/v1/basework/bootstrap')
        if status!=200:raise AssertionError('Не выполнен настоящий парольный вход: '+entry['login'])
        return p

    def state(self):
        status,p=self.request('/api/v1/central/state')
        if status!=200:raise AssertionError('Панель недоступна: '+str(status))
        return p

    def change(self,op,payload,revision=None):
        return self.post('/api/v1/central/change',{'operation':op,'payload':payload,
            'revision':self.state()['revision'] if revision is None else revision})


class Scenario:
    def __init__(self,name):
        self.fixture=json.loads((RUN/'synthetic-fixture.json').read_text(encoding='utf-8'))
        self.results=[]
        self.path=RUN/(name+'-'+time.strftime('%Y%m%d-%H%M%S')+'.json')

    def check(self,ok,name,**details):
        self.results.append({'check':name,'status':'PASS' if ok else 'FAIL',**details})
        self.path.write_text(json.dumps(self.results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if ok else 'FAIL: ')+name,flush=True)
        if not ok:raise AssertionError(name)

    def login(self,key):
        client=HTTPS();client.login(self.fixture['users'][key]);return client

    def launch(self,client,app):
        origin=ORIGINS[app]
        server=HTTPS('https://'+app+':8443')
        channel=secrets.token_urlsafe(24)
        status,attempt=server.request('/api/attempt',{'channel':channel},headers={'Origin':origin})
        if status!=200:raise AssertionError('Попытка приложения: '+str(status))
        status,code=client.post('/api/v1/central/launch',{'app':app,'origin':origin,'attempt':attempt['attempt'],
            'challenge':attempt['challenge'],'channel':channel,'contract':1})
        if status!=200:raise AssertionError('Выдача кода: '+str(status))
        payload={'attempt':attempt['attempt'],'channel':channel,'code':code['code'],'contract':1}
        status,result=server.request('/api/exchange',payload,headers={'Origin':origin})
        if status!=200:raise AssertionError('Обмен приложения: '+str(status))
        return server,result,payload

    def internal(self,app,path,payload,credential=None,headers=None):
        key=credential or self.fixture['applications'][app]
        return HTTPS().request('/api/v1/central/internal/'+path,payload,headers={
            'Origin':'','X-Application':app,'X-Credential':key['credential_id'],
            'Authorization':'Bearer '+key['service_key'],**(headers or {})})

    def direct_launch(self,client,app='faq'):
        verifier=secrets.token_urlsafe(32)
        p={'app':app,'origin':ORIGINS[app],
            'attempt':secrets.token_urlsafe(32),'challenge':hashlib.sha256(verifier.encode()).hexdigest(),
            'channel':secrets.token_urlsafe(24),'contract':1}
        status,result=client.post('/api/v1/central/launch',p)
        if status!=200:raise AssertionError('Прямой launch: '+str(status))
        return {'code':result['code'],'attempt':p['attempt'],'verifier':verifier,'channel':p['channel'],
            'origin':p['origin'],'contract':1,'aud':app,'iss':ISSUER}

