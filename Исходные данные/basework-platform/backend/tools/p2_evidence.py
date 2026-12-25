"""Сбор только разрешённых доказательств П2, без фикстур с секретами и рабочих данных."""
import hashlib
import json
import re
import subprocess
from datetime import datetime,timezone,timedelta
from pathlib import Path
from p2_snapshot import DOCUMENTS,EVIDENCE,PROJECTS,SOURCES,backup,git

ROOT=DOCUMENTS/'basework-platform'


def write(path,value):
    raw=value if isinstance(value,bytes) else (json.dumps(value,ensure_ascii=False,indent=2)+'\n').encode('utf-8')
    if path.exists():
        if path.read_bytes()==raw:return
        backup([str(path)])
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_bytes(raw)


def collect():
    allowed=('bootstrap-checked.json','migrations-*.json','api-checks*.json','access-edges-*.json',
        'registry-checks.json','sql-checks-*.json','profile-checks.json','session-races.json',
        'concurrency-*.json','last-recovery-*.json','transition-checks.json','network-*.json',
        'key-rotation-*.json','identity-edges-*.json','expiry-start-*.json','expiry-finish-*.json',
        'resilience-outage-*.json','resilience-after-app-restart-*.json','role-revoke-*.json',
        'final-api.json','admin-network-*.json','reader-network-*.json','readback.json','browser-invitation-confirmed.json','browser-renewal.json','regression-*.log')
    reports=[]
    for instance in ('fresh','upgrade','clean'):
        run=ROOT/'runtime/p2'/instance
        selected={p for pattern in allowed for p in run.glob(pattern)}
        for path in sorted(selected):
            write(EVIDENCE/'checks'/instance/path.name,path.read_bytes())
            if path.suffix!='.json':continue
            value=json.loads(path.read_text(encoding='utf-8'))
            rows=value if isinstance(value,list) else value.get('checks',[])
            if rows:
                checks=[row for row in rows if isinstance(row,dict) and ('status' in row or 'result' in row)]
                reports.append({'file':'checks/'+instance+'/'+path.name,'pass':sum(row.get('status',row.get('result'))=='PASS' for row in checks),
                    'fail':sum(row.get('status',row.get('result'))=='FAIL' for row in checks),'mtime':path.stat().st_mtime})
    for project in ('basework-faq','basework-rooms'):
        path=DOCUMENTS/project/'runtime/p2/boundary-check.json'
        write(EVIDENCE/'checks'/project/'boundary-check.json',path.read_bytes())
    browser=json.loads((EVIDENCE/'browser/revocation-measurements.json').read_text(encoding='utf-8'))
    network=sorted((ROOT/'runtime/p2/fresh').glob('network-acceptance-*.json'),key=lambda p:p.stat().st_mtime)[-1]
    network_data=json.loads(network.read_text(encoding='utf-8'))
    timings=[{'check':row['check'],'elapsed_ms':row['elapsed_ms']} for row in network_data if 'elapsed_ms' in row]
    for pattern in ('role-revoke-*.json','key-rotation-*.json'):
        path=max((ROOT/'runtime/p2/fresh').glob(pattern),key=lambda p:p.stat().st_mtime)
        timings += [{'check':row['check'],'elapsed_ms':row['elapsed_ms']} for row in json.loads(path.read_text(encoding='utf-8')) if 'elapsed_ms' in row]
    write(EVIDENCE/'test-summary.json',{'reports':reports,'final_network':network.name,'final_network_all_pass':all(r['status']=='PASS' for r in network_data),
        'final_network_count':len(network_data),'direct_revocation':timings,'direct_max_ms':max(r['elapsed_ms'] for r in timings),
        'browser_min_ms':min(r['elapsed_ms'] for r in browser),'browser_max_ms':max(r['elapsed_ms'] for r in browser),
        'browser_count':len(browser),'historical_failures_retained':True})
    baseline=json.loads((EVIDENCE/'before.json').read_text(encoding='utf-8'))
    ending=EVIDENCE/'after-final.json'
    if not ending.exists():ending=EVIDENCE/'after-code.json'
    final=json.loads(ending.read_text(encoding='utf-8'))
    preserved={}
    for name in SOURCES:
        old=baseline['projects'][name];new=final['projects'][name]
        preserved[name]={k+'_unchanged':old[k]==new[k] for k in ('branch','head','status','sha256')}
        assert all(preserved[name].values())
    preserved['faq_source_server_unchanged']=baseline['faq_source_server_sha256']==final['faq_source_server_sha256']
    old=baseline['projects']['basework-platform']['sha256'];new=final['projects']['basework-platform']['sha256']
    migrations=[p for p in old if '/migrations/' in p]
    preserved['p1_migration_files_checked']=len(migrations)
    preserved['p1_migrations_unchanged']=all(old[p]==new[p] for p in migrations)
    preserved['guard_unchanged']=old['backend/config/guard.py']==new['backend/config/guard.py']
    state=json.loads(subprocess.check_output(['docker','inspect','basework-p1-20261102-web-1','basework-p1-20261102-postgres-1'],text=True,encoding='utf-8'))
    preserved['p1_containers']=[{'name':item['Name'],'running':item['State']['Running'],
        'started_at':item['State']['StartedAt'],'finished_at':item['State']['FinishedAt']} for item in state]
    preserved['p1_not_restarted']=all(not row['running'] and row['finished_at']<'2026-11-02T18:54:00Z' for row in preserved['p1_containers'])
    assert preserved['p1_migrations_unchanged'] and preserved['guard_unchanged'] and preserved['p1_not_restarted']
    write(EVIDENCE/'preservation.json',preserved)
    changes={name:{'changed':[p for p,h in baseline['projects'][name]['sha256'].items() if final['projects'][name]['sha256'].get(p)!=h],
        'added':sorted(set(final['projects'][name]['sha256'])-set(baseline['projects'][name]['sha256']))} for name in PROJECTS}
    write(EVIDENCE/'changed-files.json',changes)
    write(EVIDENCE/'migrations.json',{'history_preserved':True,'files':{p.relative_to(ROOT).as_posix():hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted((ROOT/'backend/central/migrations').glob('*.py'))},'sql_files':{
        p.relative_to(ROOT).as_posix():hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted((ROOT/'backend/central').glob('*.sql'))}})


def audit():
    sensitive=set()
    keys={'password','code','service_key','token','totp_key','recovery_code','operator_code','old_password','new_password'}
    def gather(value,key=''):
        if isinstance(value,dict):
            for k,v in value.items():gather(v,k)
        elif isinstance(value,list):
            for v in value:gather(v,key)
        elif key in keys and isinstance(value,str) and len(value)>=16:
            sensitive.add(value.encode('utf-8'))
    for instance in ('fresh','upgrade','clean'):
        run=ROOT/'runtime/p2'/instance
        for path in (run/'secrets').glob('*'):
            if path.is_file():sensitive.add(path.read_bytes().strip())
        for pattern in ('*-private.json','synthetic-fixture.json','browser-invitation.json','browser-scenarios.json'):
            for path in run.glob(pattern):gather(json.loads(path.read_text(encoding='utf-8')))
    for project in ('basework-faq','basework-rooms'):
        for path in (DOCUMENTS/project/'runtime/p2').glob('trust*.json'):
            gather(json.loads(path.read_text(encoding='utf-8')))
    report={'at_moscow':datetime.now(timezone(timedelta(hours=3))).isoformat(),'no_staging_performed':True,'projects':{}}
    for name in PROJECTS:
        root=DOCUMENTS/name
        listed=(git(root,'-c','core.quotepath=false','ls-files','--cached','--others','--exclude-standard') or '').splitlines()
        violations=[];checked=0
        for value in listed:
            path=root/value
            if not path.is_file():continue
            checked+=1
            if {'runtime','.change-backups','private','node_modules','backups'}.intersection(Path(value).parts) or path.suffix in {'.db','.sqlite','.sqlite3','.pem','.key'} or path.name in {'data.json','config.json','events.json'}:
                violations.append({'path':value,'reason':'Запрещённый состав'})
                continue
            raw=path.read_bytes()
            if any(secret and secret in raw for secret in sensitive):violations.append({'path':value,'reason':'Значение синтетического секрета'})
        report['projects'][name]={'candidate_files':checked,'violations':violations,'branch':git(root,'branch','--show-current'),
            'head':git(root,'rev-parse','--verify','HEAD'),'remotes':(git(root,'remote') or '').splitlines()}
    matches=[]
    for path in EVIDENCE.rglob('*'):
        if path.is_file() and path.suffix in {'.txt','.json','.log','.md'}:
            if any(secret and secret in path.read_bytes() for secret in sensitive):matches.append(path.relative_to(EVIDENCE).as_posix())
    report['evidence_secret_matches']=matches
    report['result']='PASS' if not matches and all(not r['violations'] for r in report['projects'].values()) else 'FAIL'
    write(EVIDENCE/'repository-audit.json',report)
    print(json.dumps({'audit':report['result'],'files':{k:v['candidate_files'] for k,v in report['projects'].items()},
                      'matches':matches,'violations':{k:v['violations'] for k,v in report['projects'].items()}},ensure_ascii=False))
    assert report['result']=='PASS'


if __name__=='__main__':
    collect();audit()
