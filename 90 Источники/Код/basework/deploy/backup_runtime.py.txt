"""Согласованные копии PostgreSQL и SQLite; секреты остаются в защищённом каталоге сервера."""
import argparse
import fcntl
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import time
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from pathlib import Path


def backup(root, destination=None):
    root=Path(root).resolve()
    if root not in (Path('/opt/basework/production-demo2026prod'),Path('/opt/basework/stage-demo2026stage')):
        raise RuntimeError('Неизвестный экземпляр')
    marker=json.loads((root/'central/manifest.json').read_text())
    expected='production' if root.name.startswith('production') else 'stage'
    if marker['deployment']!=expected:
        raise RuntimeError('Паспорт не соответствует каталогу')
    if shutil.disk_usage('/var/backups/basework').free < 5*1024**3:
        raise RuntimeError('Для безопасного резерва требуется не менее 5 ГБ свободного места')
    stamp=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    target=Path(destination) if destination else Path('/var/backups/basework/basework-daily')/(expected+'-'+stamp)
    if not target.resolve().is_relative_to(Path('/var/backups/basework')) or target.exists():
        raise RuntimeError('Цель должна быть новым каталогом внутри /var/backups/basework')
    target.mkdir(parents=True,mode=0o700)
    os.chmod(target,0o700)
    config=json.loads((root/'compose.json').read_text())
    project='basework-'+root.name
    pg=project+'-postgres-1'
    owner=config['services']['postgres']['environment']['POSTGRES_USER']
    database='basework_'+expected
    proof={'instance':root.name,'started_at':stamp,'postgres':{},'sqlite':{},'files':{},'complete':False,
           'consistency':'Каждое хранилище согласовано отдельно; при аварийном восстановлении старые сессии отзываются.'}
    def copied(source,dest):
        dest.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        shutil.copy2(source,dest)
    with (target/'central.dump').open('xb') as out:
        subprocess.run(['docker','exec',pg,'pg_dump','-U',owner,'-d',database,'-Fc'],stdout=out,check=True)
    with (target/'roles.sql').open('xb') as out:
        subprocess.run(['docker','exec',pg,'pg_dumpall','-U',owner,'--roles-only'],stdout=out,check=True)
    acl_query="""SELECT json_agg(row_to_json(x)) FROM (
        SELECT d.datname,pg_get_userbyid(d.datdba) AS owner,d.datallowconn,
          CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
          a.privilege_type,a.is_grantable
        FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a
        ORDER BY d.datname,a.grantee,a.privilege_type) x"""
    acl=json.loads(subprocess.check_output(['docker','exec',pg,'psql','-U',owner,'-d',database,'-At','-c',acl_query],text=True))
    (target/'database-acl.json').write_text(json.dumps(acl,indent=2))
    with (target/'central.dump').open('rb') as source:
        subprocess.run(['docker','exec','-i',pg,'pg_restore','--list'],stdin=source,stdout=subprocess.DEVNULL,check=True)
    proof['postgres']['sha256']=hashlib.sha256((target/'central.dump').read_bytes()).hexdigest()
    for name in ('compose.json','Caddyfile'):
        if (root/name).is_file():copied(root/name,target/name)
    gateway_caddyfile=Path('/etc/basework-gateway/Caddyfile')
    if gateway_caddyfile.is_file():
        copied(gateway_caddyfile,target/'gateway-Caddyfile')
        proof['files']['gateway-Caddyfile']=hashlib.sha256((target/'gateway-Caddyfile').read_bytes()).hexdigest()
    for name in ('central','private-ca'):
        if (root/name).is_dir():
            shutil.copytree(root/name,target/name,ignore=shutil.ignore_patterns('.change-backups','__pycache__'))
    for app in ('faq','rooms','loads'):
        if not (root/app).is_dir():continue
        with ExitStack() as stack:
            # Совместный замок JSON и истории FAQ; это штатный межпроцессный замок приложения.
            writer=root/app/'document/writer.sqlite3'
            if writer.exists():
                guard=sqlite3.connect(writer,timeout=30)
                stack.callback(guard.close)
                guard.execute('BEGIN IMMEDIATE')
                history=sqlite3.connect('file:'+str(root/app/'document/history.sqlite3')+'?mode=ro',uri=True)
                try:
                    if history.execute('SELECT count(*) FROM changes WHERE committed=0').fetchone()[0]:
                        raise RuntimeError('FAQ содержит незавершённую запись; требуется штатная сверка')
                finally:history.close()
            for source in sorted((root/app).rglob('*')):
                if not source.is_file() or source.name.endswith(('-wal','-shm','-journal')):
                    continue
                if source.is_symlink():
                    raise RuntimeError('Неожиданная ссылка внутри хранилища')
                rel=source.relative_to(root)
                dest=target/rel
                dest.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
                with source.open('rb') as f:sqlite_file=f.read(16)==b'SQLite format 3\x00'
                if sqlite_file:
                    live=sqlite3.connect('file:'+str(source)+'?mode=ro',uri=True,timeout=30)
                    saved=sqlite3.connect(dest)
                    try:
                        live.backup(saved)
                        integrity=saved.execute('PRAGMA integrity_check').fetchall()
                        foreign=saved.execute('PRAGMA foreign_key_check').fetchall()
                        if integrity!=[('ok',)] or foreign:
                            raise RuntimeError('Не пройдена целостность SQLite '+str(rel))
                        proof['sqlite'][str(rel)]={'integrity':'ok','foreign_key_errors':0}
                    finally:live.close();saved.close()
                else:copied(source,dest)
                proof['files'][str(rel)]=hashlib.sha256(dest.read_bytes()).hexdigest()
    proof['images']={k:v['image'] for k,v in config['services'].items()}
    proof['completed_at']=datetime.now(timezone.utc).isoformat()
    proof['complete']=True
    (target/'backup-proof.json').write_text(json.dumps(proof,ensure_ascii=False,indent=2))
    if destination is None:
        prune_daily_backups(expected)
    print(json.dumps({'backup':str(target),'complete':True,'sqlite':len(proof['sqlite']),
                      'postgres_sha256':proof['postgres']['sha256']}))
    return target


def prune_daily_backups(expected,keep_days=14,min_keep=7):
    daily=Path('/var/backups/basework/basework-daily')
    if not daily.is_dir():return
    candidates=[]
    for item in sorted(daily.glob(expected+'-*')):
        if not item.is_dir():continue
        proof_file=item/'backup-proof.json'
        if not proof_file.is_file():continue
        try:
            if json.loads(proof_file.read_text()).get('complete') is True:
                candidates.append(item)
        except Exception:
            continue
    if len(candidates)<=min_keep:return
    cutoff=time.time()-keep_days*86400
    for old in candidates[:-min_keep]:
        try:
            if old.stat().st_mtime<cutoff:
                shutil.rmtree(old)
        except OSError:
            pass


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',default='/opt/basework/production-demo2026prod')
    parser.add_argument('--destination')
    args=parser.parse_args()
    os.umask(0o077)
    with open('/run/lock/basework-maintenance.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        backup(args.root,args.destination)
