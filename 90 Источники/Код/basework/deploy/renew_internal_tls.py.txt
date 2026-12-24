"""Обновление внутренних leaf-сертификатов с прежним CA и плавной перезагрузкой работников."""
import argparse
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path


def output(*args):
    return subprocess.check_output(args,text=True,stderr=subprocess.PIPE).strip()
def expires(path):
    raw=output('openssl','x509','-in',str(path),'-noout','-enddate').split('=',1)[1]
    return datetime.strptime(raw,'%b %d %H:%M:%S %Y %Z').replace(tzinfo=timezone.utc)
def fingerprint(path):
    return hashlib.sha256(subprocess.check_output(['openssl','x509','-in',str(path),'-outform','DER'])).hexdigest()
def renew_leaf(root,app,target):
    ca=root/'private-ca'
    source=root/app/'tls'
    target.mkdir(parents=True,mode=0o700)
    shutil.copy2(source/'leaf.pem',target/'previous.pem')
    extension=target/'extensions.txt'
    extension.write_text('subjectAltName=DNS:'+app+'\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n')
    output('openssl','req','-new','-key',str(source/'leaf-key.pem'),'-subj','/CN='+app,'-out',str(target/'leaf.csr'))
    output('openssl','x509','-req','-in',str(target/'leaf.csr'),'-CA',str(ca/'ca.pem'),'-CAkey',str(ca/'ca-key.pem'),
           '-set_serial',str(int.from_bytes(os.urandom(16),'big')),'-days','90','-sha256','-extfile',str(extension),'-out',str(target/'leaf.pem'))
    output('openssl','verify','-CAfile',str(ca/'ca.pem'),'-verify_hostname',app,str(target/'leaf.pem'))
    return target/'leaf.pem'
def replace_leaf(new,old):
    metadata=old.stat()
    temporary=old.with_name('leaf.next.pem')
    assert not temporary.exists()
    shutil.copyfile(new,temporary)
    os.chown(temporary,metadata.st_uid,metadata.st_gid)
    os.chmod(temporary,metadata.st_mode & 0o777)
    os.replace(temporary,old)
def live(root,app,expected):
    marker=json.loads((root/'central/manifest.json').read_text())
    host=marker['origins'][app].removeprefix('https://')
    path='/api/v1/health/ready' if app=='central' else '/health'
    code="""import hashlib,socket,ssl,sys,urllib.request
app,host,path,expected=sys.argv[1:]
context=ssl.create_default_context(cafile='/run/tls/server.pem')
with socket.create_connection((app,8443),timeout=5) as raw:
 with context.wrap_socket(raw,server_hostname=app) as conn:
  assert hashlib.sha256(conn.getpeercert(binary_form=True)).hexdigest()==expected
with urllib.request.urlopen(urllib.request.Request('https://'+app+':8443'+path,headers={'Host':host}),context=context,timeout=5) as r:
 assert r.status==200
"""
    for attempt in range(20):
        result=subprocess.run(['docker','exec','basework-'+root.name+'-central-1','python','-c',code,app,host,path,expected],capture_output=True)
        if result.returncode==0:return
        time.sleep(1)
    raise RuntimeError('Новый сертификат или готовность не подтверждены: '+app)
def main(root,force=False):
    root=Path(root).resolve()
    assert root==Path('/opt/basework/production-demo2026prod')
    assert json.loads((root/'central/manifest.json').read_text())['deployment']=='production'
    now=datetime.now(timezone.utc)
    ca_expiry=expires(root/'private-ca/ca.pem')
    if ca_expiry<now+timedelta(days=120):
        raise RuntimeError('Корневому CA осталось менее 120 дней: требуется плановая смена цепочки доверия')
    proof={'checked_at':now.isoformat(),'ca_expires':ca_expiry.isoformat(),'services':{}}
    folder=root/'.change-backups'/('tls-'+now.strftime('%Y%m%dT%H%M%SZ'))
    for app in ('central','faq','rooms'):
        old=root/app/'tls/leaf.pem'
        expiry=expires(old)
        if not force and expiry>now+timedelta(days=30):
            current=fingerprint(old)
            try:
                live(root,app,current)
            except RuntimeError:
                # Завершаем перезагрузку после прерванного обновления файла сертификата.
                output('docker','kill','--signal','HUP','basework-'+root.name+'-'+app+'-1')
                live(root,app,current)
            proof['services'][app]={'renewed':False,'expires':expiry.isoformat(),'https':True}
            continue
        previous=fingerprint(old)
        new=renew_leaf(root,app,folder/app)
        new_fingerprint=fingerprint(new)
        replace_leaf(new,old)
        container='basework-'+root.name+'-'+app+'-1'
        try:
            output('docker','kill','--signal','HUP',container)
            live(root,app,new_fingerprint)
        except Exception:
            replace_leaf(folder/app/'previous.pem',old)
            output('docker','kill','--signal','HUP',container)
            live(root,app,previous)
            raise
        proof['services'][app]={'renewed':True,'old_sha256':previous,'sha256':new_fingerprint,'expires':expires(old).isoformat(),'https':True}
    path=root/'central'/('tls-maintenance-'+now.strftime('%Y%m%dT%H%M%SZ')+'.json')
    path.write_text(json.dumps(proof,indent=2))
    print(json.dumps({'proof':str(path),'renewed':[k for k,v in proof['services'].items() if v['renewed']]}))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',default='/opt/basework/production-demo2026prod')
    parser.add_argument('--force',action='store_true')
    args=parser.parse_args()
    os.umask(0o077)
    with open('/run/lock/basework-maintenance.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        main(args.root,args.force)
