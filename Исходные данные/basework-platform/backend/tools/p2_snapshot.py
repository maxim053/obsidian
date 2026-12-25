"""Адресные снимки и резервы П2; рабочие документы и секреты не читаются."""
import argparse
import hashlib
import json
import subprocess
from datetime import datetime, timezone, timedelta
from pathlib import Path

DOCUMENTS = Path(__file__).resolve().parents[3]
EVIDENCE = DOCUMENTS / 'docs/artifacts/П2-2026-11-02'
PROJECTS = ('basework-platform', 'basework-faq', 'basework-rooms')
SOURCES = ('legacy-workspace-prep', 'legacy-workspace', 'rooms-service')


def git(root, *args):
    result = subprocess.run(['git', '-C', str(root), *args], capture_output=True, encoding='utf-8')
    return result.stdout.strip() if result.returncode == 0 else None


def safe(path):
    forbidden = {'private', 'runtime', 'runtime-p2', '.git', '.venv', 'node_modules',
                 '.change-backups', '__pycache__', 'backups', 'dist', 'coverage'}
    return not forbidden.intersection(path.parts) and path.name not in {
        'data.json', 'config.json', 'events.json'} and not path.name.startswith('.env') and path.suffix not in {'.db', '.sqlite', '.sqlite3', '.pem', '.key'}


def snapshot(name):
    output = {'at_moscow': datetime.now(timezone(timedelta(hours=3))).isoformat(), 'projects': {}}
    for name_ in (*PROJECTS, *SOURCES):
        root = DOCUMENTS / name_
        candidates = git(root, 'ls-files', '--cached', '--others', '--exclude-standard') or ''
        paths = [Path(p) for p in candidates.splitlines() if safe(Path(p))]
        output['projects'][name_] = {
            'path': str(root), 'branch': git(root, 'branch', '--show-current'),
            'head': git(root, 'rev-parse', '--verify', 'HEAD'),
            'status': git(root, 'status', '--short', '--untracked-files=normal'),
            'remotes': (git(root, 'remote') or '').splitlines(),
            'sha256': {p.as_posix(): hashlib.sha256((root / p).read_bytes()).hexdigest()
                       for p in paths if (root / p).is_file() and not (root / p).is_symlink()},
        }
    faq = DOCUMENTS / 'faq-dashboard/server.py'
    output['faq_source_server_sha256'] = hashlib.sha256(faq.read_bytes()).hexdigest()
    path = EVIDENCE / (name + '.json')
    with path.open('x', encoding='utf-8') as stream:
        json.dump(output, stream, ensure_ascii=False, indent=2)
    print(json.dumps({'snapshot': str(path), 'files': {k: len(v['sha256']) for k, v in output['projects'].items()}}, ensure_ascii=False))


def backup(paths):
    stamp = datetime.now(timezone(timedelta(hours=3))).strftime('%Y-%m-%d-p2-%H%M%S-%f')
    for value in paths:
        file = Path(value).resolve(strict=True)
        root = next((DOCUMENTS / n for n in (*PROJECTS, 'BaseWork') if file.is_relative_to(DOCUMENTS / n)), None)
        if root is None or file.is_symlink():
            raise SystemExit('Файл вне разрешённого проекта')
        target = root / '.change-backups' / stamp / file.relative_to(root)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as out:
            out.write(file.read_bytes())
        print(str(target))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['snapshot', 'backup'])
    parser.add_argument('paths', nargs='+')
    args = parser.parse_args()
    snapshot(args.paths[0]) if args.action == 'snapshot' else backup(args.paths)
