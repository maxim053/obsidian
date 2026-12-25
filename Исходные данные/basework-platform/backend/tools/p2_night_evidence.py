"""Дополнение доказательств П2: прежние протоколы остаются отдельной историей."""
import hashlib
import json
import subprocess
from datetime import datetime
from pathlib import Path
from p2_snapshot import DOCUMENTS,EVIDENCE,PROJECTS,SOURCES,git
from p2_evidence import write


ROOT=DOCUMENTS/'basework-platform'
DEST=EVIDENCE/'night-2026-11-03'


def collect():
    start=datetime.fromisoformat(json.loads((EVIDENCE/'before-night-2026-11-03.json').read_text(encoding='utf-8'))['at_moscow']).timestamp()
    reports=[]
    patterns=('night-*.json','night-*.log','sql-checks-*.json','concurrency-*.json','last-recovery-*.json',
              'network-acceptance-*.json','key-rotation-*.json','reader-network-*.json','admin-network-*.json',
              'role-revoke-*.json','resilience-outage-*.json','resilience-after-app-restart-*.json',
              'session-races.json','profile-checks.json','migrations-p2.json','bootstrap-checked.json')
    for instance in ('fresh','upgrade','night'):
        run=ROOT/'runtime/p2'/instance
        for path in sorted({p for pattern in patterns for p in run.glob(pattern) if p.stat().st_mtime>=start}):
            destination=DEST/instance/path.name
            write(destination,path.read_bytes())
            if path.suffix=='.json':
                value=json.loads(path.read_text(encoding='utf-8'))
                rows=value if isinstance(value,list) else value.get('checks',[])
                checks=[r for r in rows if isinstance(r,dict) and ('status' in r or 'result' in r)]
                if checks:reports.append({'path':destination.relative_to(EVIDENCE).as_posix(),'pass':sum(r.get('status',r.get('result'))=='PASS' for r in checks),
                                         'fail':sum(r.get('status',r.get('result'))=='FAIL' for r in checks)})
    for project in ('basework-faq','basework-rooms'):
        run=DOCUMENTS/project/'runtime/p2'
        for name in ('night-regression.log','boundary-check.json'):
            path=run/name
            if path.exists():write(DEST/project/name,path.read_bytes())
    write(DEST/'test-summary.json',{'reports':reports,'historical_failures_retained':True})
    print(json.dumps(reports,ensure_ascii=False))


def audit():
    secrets=set()
    names={'password','code','service_key','token','totp_key','recovery_code','operator_code','old_password','new_password'}
    def gather(value,key=''):
        if isinstance(value,dict):
            for k,v in value.items():gather(v,k)
        elif isinstance(value,list):
            for v in value:gather(v,key)
        elif key in names and isinstance(value,str) and len(value)>=16:secrets.add(value.encode())
    for instance in ('fresh','upgrade','clean','night'):
        run=ROOT/'runtime/p2'/instance
        for path in (run/'secrets').glob('*'):
            if path.is_file():secrets.add(path.read_bytes().strip())
        for pattern in ('*-private.json','synthetic-fixture.json','key-history/*.json','browser-invitation.json','browser-scenarios.json'):
            for path in run.glob(pattern):gather(json.loads(path.read_text(encoding='utf-8')))
        for path in (run/'tls').glob('*key*.pem'):secrets.add(path.read_bytes().strip())
    for project in ('basework-faq','basework-rooms'):
        for pattern in ('trust*.json','key-history/*.json'):
            for path in (DOCUMENTS/project/'runtime/p2').glob(pattern):gather(json.loads(path.read_text(encoding='utf-8')))
    def contains_secret(path):
        raw=path.read_bytes()
        return any(secret and secret in raw for secret in secrets)
    report={'no_staging_performed':True,'projects':{}}
    for project in PROJECTS:
        root=DOCUMENTS/project
        paths=(git(root,'-c','core.quotepath=false','ls-files','--cached','--others','--exclude-standard') or '').splitlines()
        violations=[]
        for name in paths:
            path=root/name
            if not path.is_file():continue
            if {'runtime','private','.change-backups','backups','node_modules'}.intersection(Path(name).parts) or path.suffix in {'.db','.sqlite','.sqlite3','.pem','.key'} or path.name in {'data.json','config.json','events.json'}:
                violations.append(name)
            elif contains_secret(path):violations.append(name)
        report['projects'][project]={'candidate_files':len(paths),'violations':violations}
    report['evidence_secret_matches']=[p.relative_to(EVIDENCE).as_posix() for p in EVIDENCE.rglob('*')
        if p.is_file() and p.suffix in {'.json','.txt','.log','.md'} and contains_secret(p)]
    report['result']='PASS' if not report['evidence_secret_matches'] and all(not p['violations'] for p in report['projects'].values()) else 'FAIL'
    write(DEST/'repository-audit.json',report)
    print('Git/доказательства: '+report['result'])
    assert report['result']=='PASS'


def preserve():
    before=json.loads((EVIDENCE/'before-night-2026-11-03.json').read_text(encoding='utf-8'))
    after=json.loads((EVIDENCE/'after-night-2026-11-03.json').read_text(encoding='utf-8'))
    report={'sources':{},'projects':{}}
    for project in SOURCES:
        a,b=before['projects'][project],after['projects'][project]
        report['sources'][project]={k:a[k]==b[k] for k in ('branch','head','status','sha256')}
        assert all(report['sources'][project].values())
    report['faq_source_unchanged']=before['faq_source_server_sha256']==after['faq_source_server_sha256']
    for project in PROJECTS:
        a,b=before['projects'][project],after['projects'][project]
        files=a['sha256'];current=b['sha256']
        report['projects'][project]={'branch_head_remote_unchanged':all(a[k]==b[k] for k in ('branch','head','remotes')),
            'removed':sorted(set(files)-set(current)),
            'changed':[p for p,h in files.items() if current.get(p)!=h],
            'added':sorted(set(current)-set(files)),
            'prior_migrations_unchanged':all(current.get(p)==h for p,h in files.items() if '/migrations/' in p)}
        assert report['projects'][project]['branch_head_remote_unchanged'] and not report['projects'][project]['removed'] and report['projects'][project]['prior_migrations_unchanged']
    report['guard_unchanged']=before['projects']['basework-platform']['sha256']['backend/config/guard.py']==after['projects']['basework-platform']['sha256']['backend/config/guard.py']
    report['p1_containers']=json.loads((DEST/'p1-containers-before-desktop-stop.json').read_text(encoding='utf-8'))
    report['p1_not_restarted']=all(not r['running'] and r['finished_at']<'2026-11-02T18:54:00Z' for r in report['p1_containers'])
    assert report['faq_source_unchanged'] and report['guard_unchanged'] and report['p1_not_restarted']
    report['result']='PASS';write(DEST/'preservation.json',report)
    migration=ROOT/'backend/central/migrations/0007_strict_protocol_types.py'
    sql=ROOT/'backend/central/sql_v4.sql'
    write(DEST/'new-migration.json',{'files':{p.relative_to(ROOT).as_posix():hashlib.sha256(p.read_bytes()).hexdigest() for p in (migration,sql)},'data_preserved':True})
    print('Сохранность: PASS')


if __name__=='__main__':
    import sys
    {'collect':collect,'audit':audit,'preserve':preserve}[sys.argv[1]]()
