"""Восстановление полного комплекта только в новый изолированный экземпляр с отзывом старых сессий."""
import hashlib,json,os,shutil,sqlite3,subprocess,time
from pathlib import Path
import argparse,re
parser=argparse.ArgumentParser()
parser.add_argument('--backup',required=True)
parser.add_argument('--instance',required=True)
args=parser.parse_args()
assert re.fullmatch(r'adminrestore[a-z0-9]{1,20}',args.instance)
BACKUP=Path(args.backup).resolve()
assert BACKUP.is_relative_to(Path('/var/backups/basework'))
initial=json.loads((BACKUP/'backup-proof.json').read_text())
assert initial['complete'] and (BACKUP/'database-acl.json').is_file()
SOURCE=Path('/opt/basework')/initial['instance']
mode=json.loads((BACKUP/'central/manifest.json').read_text())['deployment']
assert mode in ('stage','production')
ROOT=Path('/opt/basework')/(mode+'-'+args.instance)
PROJECT='basework-'+ROOT.name
DATABASE='basework_'+mode
OLD_PROJECT='basework-'+SOURCE.name
assert not ROOT.exists()
for kind,name in [('volume',PROJECT+'_pgdata'),('network',PROJECT+'_database'),('network',PROJECT+'_applications')]:
    if subprocess.run(['docker',kind,'inspect',name],capture_output=True).returncode==0:
        raise RuntimeError('Целевой том или сеть уже существуют: '+name)
proof=json.loads((BACKUP/'backup-proof.json').read_text());assert proof['complete']
assert hashlib.sha256((BACKUP/'central.dump').read_bytes()).hexdigest()==proof['postgres']['sha256']
ROOT.mkdir(mode=0o700)
for name in ('central','faq','rooms','loads','private-ca'):
    if not (BACKUP/name).exists():continue
    shutil.copytree(BACKUP/name,ROOT/name)
    if name!='private-ca':
        for item in [ROOT/name,*(ROOT/name).rglob('*')]:os.chown(item,10001,10001)
marker_path=ROOT/'central/manifest.json';marker=json.loads(marker_path.read_text());marker['instance']=args.instance;marker_path.write_text(json.dumps(marker))
config=json.loads((BACKUP/'compose.json').read_text().replace(str(SOURCE),str(ROOT)).replace(OLD_PROJECT,PROJECT))
config['name']=PROJECT
config['services'].pop('proxy',None)
config['networks']={'database':{'internal':True},'applications':{'internal':True}}
for name,service in config['services'].items():
    service.pop('ports',None)
    service['networks']=['database'] if name=='postgres' else ['applications'] if name in ('faq','rooms','loads') else ['database','applications']
config['services']['postgres']['environment']['POSTGRES_USER']='restore_operator'
compose_path=ROOT/'compose.json';compose_path.write_text(json.dumps(config,indent=2))
c=['docker','compose','-f',str(compose_path)]
subprocess.run(c+['up','-d','postgres'],check=True)
pg=PROJECT+'-postgres-1'
for attempt in range(30):
    if subprocess.run(['docker','exec',pg,'pg_isready','-U','restore_operator','-d',DATABASE],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0:break
    time.sleep(1)
else:raise RuntimeError('Новый PostgreSQL не готов')
def sql(query):
    return subprocess.check_output(['docker','exec',pg,'psql','-U','restore_operator','-d',DATABASE,'-At','-v','ON_ERROR_STOP=1','-c',query],text=True).strip()
assert sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'")=='0'
with (BACKUP/'roles.sql').open('rb') as source:
    subprocess.run(['docker','exec','-i',pg,'psql','-U','restore_operator','-d',DATABASE,'-v','ON_ERROR_STOP=1'],stdin=source,stdout=subprocess.DEVNULL,check=True)
with (BACKUP/'central.dump').open('rb') as source:
    subprocess.run(['docker','exec','-i',pg,'pg_restore','-U','restore_operator','-d',DATABASE,'--exit-on-error','--single-transaction'],stdin=source,check=True)
acl=json.loads((BACKUP/'database-acl.json').read_text())
def ident(value):return '"'+value.replace('"','""')+'"'
statements=[]
for name in sorted({row['datname'] for row in acl}):
    assert name in (DATABASE,'postgres','template0','template1')
    rows=[row for row in acl if row['datname']==name]
    statements += ['ALTER DATABASE '+ident(name)+' OWNER TO '+ident(rows[0]['owner']),
                   'REVOKE ALL ON DATABASE '+ident(name)+' FROM PUBLIC']
    for row in rows:
        assert row['privilege_type'] in ('CONNECT','CREATE','TEMPORARY')
        statements.append('GRANT '+row['privilege_type']+' ON DATABASE '+ident(name)+' TO '+
            ('PUBLIC' if row['grantee']=='PUBLIC' else ident(row['grantee']))+(' WITH GRANT OPTION' if row['is_grantable'] else ''))
sql('BEGIN;'+ ';'.join(statements)+';COMMIT;')
sqlite_results={}
for rel in proof['sqlite']:
    restored=ROOT/rel
    assert hashlib.sha256(restored.read_bytes()).hexdigest()==proof['files'][rel]
    db=sqlite3.connect('file:'+str(restored)+'?mode=ro',uri=True)
    assert db.execute('PRAGMA integrity_check').fetchall()==[('ok',)] and not db.execute('PRAGMA foreign_key_check').fetchall()
    sqlite_results[rel]='ok';db.close()
tables=sql("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename").splitlines()
counts={t:int(sql('SELECT count(*) FROM '+t)) for t in tables}
revoked={t:int(sql('SELECT count(*) FROM '+t+' WHERE revoked_at IS NOT NULL')) for t in ('account_security_accountsession','account_security_trusteddevice','central_applicationsession')}
result={'backup':str(BACKUP),'root':str(ROOT),'project':PROJECT,'published_ports':[],
        'sqlite':sqlite_results,'tables':counts,'revoked_preserved':revoked,
        'faq_sha256':hashlib.sha256((ROOT/'faq/document/data.json').read_bytes()).hexdigest(),
        'networks_internal':True,'postgres_restored':True,'source_unchanged':True}
# Восстановление не возвращает доверие и допуски, отозванные после времени резервирования.
# Пароли, MFA, предметные данные и роли сохраняются; следующий вход штатный.
sql("BEGIN; SELECT central_revoke(id) FROM ownership_user ORDER BY id; INSERT INTO account_security_securityevent(user_id,kind,occurred_at) SELECT id,'restore_fence',clock_timestamp() FROM ownership_user; COMMIT;")
assert sql("SELECT count(*) FROM account_security_accountsession WHERE revoked_at IS NULL")=='0'
assert sql("SELECT count(*) FROM account_security_trusteddevice WHERE revoked_at IS NULL")=='0'
result['old_sessions_and_trust_fenced']=True
result['database_acl_restored']=True
(ROOT/'central/restore-integrity.json').write_text(json.dumps(result,indent=2))
services=[name for name in ('central','faq','rooms','loads') if name in config['services']]
subprocess.run(c+['up','-d','--no-deps',*services],check=True)

print('EVIDENCE='+str(ROOT/'central/restore-integrity.json'))
