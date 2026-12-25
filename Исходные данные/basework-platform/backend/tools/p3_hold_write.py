"""Воспроизводим ожидание настоящей записи только в синтетической SQLite П3."""
import argparse
import json
import re
import sqlite3
import time
from pathlib import Path


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('application', choices=['faq', 'rooms'])
    parser.add_argument('label')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-z0-9-]{1,50}', args.label):
        raise SystemExit('Неверная метка проверки')
    documents = Path(__file__).resolve().parents[3]
    run = documents / ('basework-faq' if args.application == 'faq' else 'basework-rooms') / 'runtime/p3'
    if json.loads((run / 'instance.json').read_text()) != {
        'project': 'basework-p3-20261103', 'application': args.application, 'synthetic_only': True
    }:
        raise SystemExit('Неверный экземпляр')
    db_path = run / ('identity.sqlite3' if args.application == 'faq' else 'data/rooms.sqlite3')
    release = run / ('release-lock-' + args.label)
    if release.exists():
        raise SystemExit('Метка уже использована')
    started = time.time()
    with sqlite3.connect(db_path, timeout=5) as db:
        db.execute('BEGIN IMMEDIATE')
        print('LOCK_READY ' + args.label, flush=True)
        while not release.exists() and time.time() - started < 60:
            time.sleep(.05)
        db.rollback()
    result = {'application': args.application, 'label': args.label,
              'started_ms': round(started * 1000), 'released_ms': round(time.time() * 1000),
              'controlled_release': release.exists(), 'data_changed': False}
    (run / ('write-lock-' + args.label + '.json')).write_text(json.dumps(result), encoding='utf-8')
    print(json.dumps(result), flush=True)
