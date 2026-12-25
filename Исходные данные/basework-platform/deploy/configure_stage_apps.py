"""Однократное связывание новых П7-приложений с центральными UUID и ключами."""
import json
import os
from pathlib import Path
import shutil

ROOT = Path('/opt/basework/stage-demo2026stage')


def main():
    marker = json.loads((ROOT / 'central/manifest.json').read_text())
    if marker['deployment'] != 'stage' or marker['synthetic_only'] is not True:
        raise RuntimeError('Только синтетический П7')
    fixture = json.loads((ROOT / 'central/synthetic-fixture.json').read_text())
    for app in ('faq', 'rooms'):
        path = ROOT / app / 'trust.json'
        value = json.loads(path.read_text())
        if value['application'] != app or value['credential_id']:
            raise RuntimeError('Приложение уже связано; повтор запрещён')
        backup = ROOT / '.change-backups/initial-trust' / app / 'trust.json'
        backup.parent.mkdir(parents=True, exist_ok=True)
        if backup.exists():
            raise RuntimeError('Резерв уже существует; сначала сверить результат')
        shutil.copy2(path, backup)
        value.update({k: fixture['applications'][app][k] for k in ('service_key', 'credential_id')})
        temp = path.with_suffix('.new')
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(value, f)
            f.flush()
            os.fsync(f.fileno())
        os.chown(temp, 10001, 10001)
        os.replace(temp, path)
    print('Два приложения П7 связаны с центром; ключи не выводятся')


if __name__ == '__main__':
    main()
