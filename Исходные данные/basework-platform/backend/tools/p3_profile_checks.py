"""Неверная конфигурация П3 должна отвергаться до любого сетевого подключения."""
import json
import os
import subprocess
import sys
from tools.p3_database import RUN


def main():
    cases={'BASEWORK_PROFILE':'basework-p1','BASEWORK_P3_INSTANCE':'real','BASEWORK_P3_PHASE':'live',
        'ENVIRONMENT':'production','DB_HOST':'localhost','DB_PORT':'5433','DB_NAME':'postgres','DB_USER':'postgres',
        'DB_PASSWORD_FILE':'/run/secrets/db_bootstrap_password','PROCESS_MODE':'unknown',
        'EXTERNAL_READS_ENABLED':'true','EXTERNAL_WRITES_ENABLED':'true','REAL_MESSAGES_ENABLED':'true',
        'SCHEDULES_ENABLED':'true','BASEWORK_FAQ_URL':'https://unknown.invalid','BASEWORK_ROOMS_URL':'https://unknown.invalid',
        'BASEWORK_ROOMS_WRITES':'1','BASEWORK_OIDC_ENABLED':'1','BASEWORK_PERSONAL_CONFIG_FILE':'/tmp/old.json',
        'BASEWORK_P1_CLUSTER':'old','MFA_ENCRYPTION_KEY_FILE':'/tmp/key','DJANGO_SECRET_KEY_FILE':'/tmp/key'}
    probe="import socket;socket.socket.connect=lambda *a,**k: (_ for _ in ()).throw(AssertionError('Сеть до валидации'));import django;django.setup()"
    results=[]
    for name,value in cases.items():
        result=subprocess.run([sys.executable,'-c',probe],env={**os.environ,name:value},capture_output=True,text=True)
        passed=result.returncode!=0 and 'django.core.exceptions.ImproperlyConfigured:' in result.stderr
        results.append({'parameter':name,'result':'PASS' if passed else 'FAIL'})
        (RUN/'profile-checks.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
        print(('PASS: ' if passed else 'FAIL: ')+name,flush=True)
        if not passed:raise AssertionError('Неверная конфигурация не отклонена: '+name)


if __name__=='__main__':main()
