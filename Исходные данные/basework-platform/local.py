"""Собственный локальный профиль П1; только существующие образы, без скачивания."""
from pathlib import Path
import subprocess
import json
import secrets
import sys

ROOT=Path(__file__).resolve().parent
RUN=ROOT/'runtime'
PROJECT='basework-p1-20261102'

def invoke(*args,check=True):
    return subprocess.run(list(args),check=check)

def prepare():
    if RUN.exists():
        raise SystemExit('runtime уже существует; повторная генерация секретов запрещена')
    RUN.mkdir()
    keydir=RUN/'secrets';keydir.mkdir()
    for name in ('db_bootstrap_password','db_migrator_password','db_web_password','django_secret_key'):
        (keydir/name).write_text(secrets.token_urlsafe(48),encoding='utf-8')
    import base64
    (keydir/'mfa_encryption_key').write_bytes(base64.urlsafe_b64encode(secrets.token_bytes(32)))
    (keydir/'isolation_signing_key').write_bytes(secrets.token_bytes(32))
    (RUN/'manifest.json').write_text(json.dumps({'project':PROJECT,'synthetic_only':True}))
    def image(tag):
        return json.loads(subprocess.check_output(['docker','image','inspect',tag]))[0]['Id']
    pins=json.loads((ROOT/'toolchain.json').read_text())
    images={name:image(pins[name]) for name in ('python','postgres')}
    if any(images[name]!=pins[name] for name in images):
        raise SystemExit('Не совпали закреплённые локальные образы')
    (RUN/'images.json').write_text(json.dumps(images,indent=2))
    env={
        'BASEWORK_PROFILE':'basework-local','BASEWORK_P1_CLUSTER':PROJECT,
        'BASEWORK_SHELL_ORIGIN':'http://shell.basework-p1.localhost:18710',
        'BASEWORK_FAQ_ORIGIN':'http://faq.basework-p1.localhost:18720',
        'BASEWORK_ROOMS_ORIGIN':'http://rooms.basework-p1.localhost:18730',
        'ENVIRONMENT':'beta','PROCESS_MODE':'migrate','DB_HOST':'postgres','DB_PORT':'5432',
        'DB_NAME':'mw_beta','DB_USER':'mw_beta_migrator',
        'DB_PASSWORD_FILE':'/run/secrets/db_migrator_password',
        'DJANGO_SECRET_KEY_FILE':'/run/secrets/django_secret_key',
        'MFA_ENCRYPTION_KEY_FILE':'/run/secrets/mfa_encryption_key',
        'ISOLATION_KEY_FILE':'/run/secrets/isolation_signing_key',
        'DJANGO_SETTINGS_MODULE':'config.p1_settings',
        'PYTHONPATH':'/workspace/backend','PYTHONDONTWRITEBYTECODE':'1',
    }
    mounts=[str(ROOT/'backend')+':/workspace/backend:ro',str(keydir)+':/run/secrets:ro',str(RUN)+':/run/basework-p1']
    worker={'image':images['python'],'pull_policy':'never','working_dir':'/workspace/backend',
            'entrypoint':['python'],'volumes':mounts,'environment':env,'networks':['isolated']}
    web_mounts=[str(ROOT/'backend')+':/workspace/backend:ro',str(RUN/'manifest.json')+':/run/basework-p1/manifest.json:ro']
    web_mounts += [str(keydir/name)+':/run/secrets/'+name+':ro' for name in (
        'db_web_password','django_secret_key','mfa_encryption_key','isolation_signing_key')]
    web={**worker,'volumes':web_mounts,'environment':{**env,'PROCESS_MODE':'web','DB_USER':'mw_beta_web','DB_PASSWORD_FILE':'/run/secrets/db_web_password'},
         'entrypoint':['gunicorn'],'command':['config.wsgi:application','--bind','0.0.0.0:8000','--workers','1','--access-logfile','-'],
         'ports':['127.0.0.1:18711:8000'], 'networks':['isolated','loopback']}
    compose={'name':PROJECT,'services':{
        'postgres':{'image':images['postgres'],'pull_policy':'never',
                    'environment':{'POSTGRES_DB':'mw_beta','POSTGRES_USER':'mw_beta_bootstrap',
                                   'POSTGRES_PASSWORD_FILE':'/run/secrets/db_bootstrap_password'},
                    'volumes':['pgdata:/var/lib/postgresql/data',str(keydir)+':/run/secrets:ro'],
                    'command':['postgres','-c','cluster_name='+PROJECT],
                    'healthcheck':{'test':['CMD-SHELL','pg_isready -U mw_beta_bootstrap -d mw_beta'],'interval':'2s','timeout':'3s','retries':25},
                    'networks':['isolated']},'worker':worker,'web':web},
        'networks':{'isolated':{'internal':True},'loopback':{}},'volumes':{'pgdata':{'labels':{'basework.purpose':PROJECT}}}}
    (RUN/'compose.json').write_text(json.dumps(compose,ensure_ascii=False,indent=2),encoding='utf-8')
    print('Профиль и новые временные секреты подготовлены; значения не выводятся')

def compose(*args,check=True,tls=False):
    return invoke('docker','compose','-f',str(RUN/('compose.tls.json' if tls else 'compose.json')),*args,check=check)

def prepare_tls():
    if not (RUN/'tls/server.pem').is_file() or not (RUN/'tls/server-key.pem').is_file():
        raise SystemExit('Сначала local.py tls-certificate; доверие браузера согласуется отдельно')
    data=json.loads((RUN/'compose.json').read_text())
    web=data['services']['web']
    web['environment'].update(BASEWORK_PROFILE='basework-local-tls',
        BASEWORK_SHELL_ORIGIN='https://shell.basework-p1.localhost:18712')
    web['ports']=['127.0.0.1:18713:8000']
    web['volumes'] += [str(RUN/'tls/server.pem')+':/run/tls/server.pem:ro',
                       str(RUN/'tls/server-key.pem')+':/run/tls/server-key.pem:ro']
    web['command'] += ['--certfile','/run/tls/server.pem','--keyfile','/run/tls/server-key.pem']
    path=RUN/'compose.tls.json'
    if path.exists():
        if json.loads(path.read_text()) != data:
            raise SystemExit('Существующий TLS-профиль отличается; не перезаписывать')
    else:
        with path.open('x',encoding='utf-8') as out:json.dump(data,out,ensure_ascii=False,indent=2)
    print('Точный локальный TLS-профиль готов; доверие Windows не менялось')

if __name__=='__main__':
    action=sys.argv[1]
    if action=='prepare':prepare()
    elif action=='up':compose('up','-d','--wait','postgres')
    elif action=='bootstrap':compose('run','--rm','--no-deps','worker','-m','tools.p1_database','bootstrap')
    elif action=='migrate':compose('run','--rm','--no-deps','worker','-m','tools.p1_database','migrate')
    elif action=='run':compose('up','-d','--no-deps','web')
    elif action=='stop':compose('stop')
    elif action=='tls-certificate':compose('run','--rm','--no-deps','worker','-m','tools.p1_tls_certificate')
    elif action=='tls-prepare':prepare_tls()
    elif action=='run-tls':
        prepare_tls()
        compose('up','-d','--no-deps','web',tls=True)
    elif action=='check':compose('run','--rm','--no-deps','worker','-m','tools.p1_checks')
    elif action=='regressions':compose('run','--rm','--no-deps','worker','manage.py','test',
            'account_security.tests.test_http','account_security.tests.test_transactions',
            'basework.tests.test_user_admin','basework.tests.test_personal_access',
            '--settings=config.basework_local_checks','--verbosity=1')
    else:raise SystemExit('Неизвестная команда П1')
