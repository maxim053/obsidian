"""Отказ до подключения к БД при неизвестном профиле или подмене настроек."""
import os
import sys
import json
import subprocess
from pathlib import Path

def main():
    cases={
        'BASEWORK_PROFILE':'basework-production','BASEWORK_P1_CLUSTER':'old-cluster',
        'BASEWORK_SHELL_ORIGIN':'https://unknown.invalid',
        'BASEWORK_FAQ_ORIGIN':'http://localhost:8000','BASEWORK_ROOMS_ORIGIN':'http://localhost:8080',
        'ENVIRONMENT':'production','DB_HOST':'localhost','DB_PORT':'5433','DB_NAME':'mw_local',
        'DB_USER':'postgres','DB_PASSWORD_FILE':'/run/secrets/db_bootstrap_password',
        'PROCESS_MODE':'unknown','EXTERNAL_READS_ENABLED':'true','EXTERNAL_WRITES_ENABLED':'true',
        'REAL_MESSAGES_ENABLED':'true','SCHEDULES_ENABLED':'true','BASEWORK_FAQ_URL':'http://unknown.invalid',
        'BASEWORK_ROOMS_URL':'http://unknown.invalid','BASEWORK_ROOMS_WRITES':'1','BASEWORK_OIDC_ENABLED':'1',
        'BASEWORK_PERSONAL_CONFIG_FILE':'/tmp/old.json','ISOLATION_KEY_FILE':'/tmp/key',
        'MFA_ENCRYPTION_KEY_FILE':'/tmp/key','DJANGO_SECRET_KEY_FILE':'/tmp/key',
    }
    results=[]
    # Проверка импортирует только конфигурацию; сетевой вызов является ошибкой теста.
    probe="import socket; socket.socket.connect=lambda *a,**k: (_ for _ in ()).throw(AssertionError('Сеть до валидации')); import django; django.setup()"
    for key,value in cases.items():
        env=dict(os.environ,**{key:value})
        # Проверка SQL-ключа выполняется штатным guard только у web-процесса.
        if key=='ISOLATION_KEY_FILE':
            env.update(PROCESS_MODE='web',DB_USER='mw_beta_web',DB_PASSWORD_FILE='/run/secrets/db_web_password')
        result=subprocess.run([sys.executable,'-c',probe],env=env,capture_output=True,text=True)
        if result.returncode==0 or 'django.core.exceptions.ImproperlyConfigured:' not in result.stderr:
            raise AssertionError('Профиль не отклонён до сети: '+key)
        results.append({'parameter':key,'result':'PASS'})
        print('PASS: отказ до сети при подмене '+key,flush=True)
    tls_env=dict(os.environ,BASEWORK_PROFILE='basework-local-tls',
        BASEWORK_SHELL_ORIGIN='https://shell.basework-p1.localhost:18712',
        PROCESS_MODE='web',DB_USER='mw_beta_web',DB_PASSWORD_FILE='/run/secrets/db_web_password')
    for label,env,valid in [
        ('точный TLS-профиль web',tls_env,True),
        ('TLS-профиль с HTTP origin',{**tls_env,'BASEWORK_SHELL_ORIGIN':'http://shell.basework-p1.localhost:18710'},False),
        ('HTTP-профиль с TLS origin',{**os.environ,'BASEWORK_SHELL_ORIGIN':'https://shell.basework-p1.localhost:18712'},False),
        ('TLS-профиль с внешней записью',{**tls_env,'EXTERNAL_WRITES_ENABLED':'true'},False),
    ]:
        result=subprocess.run([sys.executable,'-c',probe],env=env,capture_output=True,text=True)
        if (valid and result.returncode!=0) or (not valid and (result.returncode==0 or 'django.core.exceptions.ImproperlyConfigured:' not in result.stderr)):
            raise AssertionError('Не пройдена граница TLS: '+label)
        results.append({'parameter':label,'result':'PASS'})
        print('PASS: '+label,flush=True)
    Path('/run/basework-p1/profile-checks.json').write_text(json.dumps({'passed':len(results),'failed':0,'checks':results},ensure_ascii=False,indent=2))

if __name__=='__main__':main()
