"""Восстановление центра только в новый рабочий том; исходная БД не меняется."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

ROOT = Path('/opt/basework/production-demo2026prod')
BACKUP = Path('/var/backups/basework/basework-move-20260101T000000Z')
CONTAINER = 'basework-production-demo2026prod-postgres-1'


def sql(query):
    return subprocess.check_output(['docker', 'exec', CONTAINER, 'psql', '-U', 'mw_beta_bootstrap', '-d', 'basework_production', '-At', '-c', query], text=True).strip()


def main():
    marker = json.loads((ROOT / 'central/manifest.json').read_text())
    if marker['deployment'] != 'production' or marker['synthetic_only'] is not False or marker['instance'] != 'demo2026prod':
        raise RuntimeError('Не тот целевой экземпляр')
    expected = 'basework_production|mw_beta_bootstrap|basework-production-demo2026prod'
    if sql("SELECT current_database(),session_user,current_setting('cluster_name')") != expected:
        raise RuntimeError('Адрес цели не совпал')
    if sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'") != '0':
        raise RuntimeError('Целевая база уже содержит данные; восстановление поверх запрещено')
    dump = BACKUP / 'central-source.dump'
    proof = json.loads((BACKUP / 'central-backup-proof.json').read_text())
    if hashlib.sha256(dump.read_bytes()).hexdigest() != proof['sha256']:
        raise RuntimeError('Хеш резервной копии отличается')
    saved = ROOT / '.change-backups/generated-center-keys'
    saved.mkdir(parents=True, exist_ok=False, mode=0o700)
    for name in ('django_secret_key', 'isolation_signing_key', 'mfa_encryption_key'):
        target = ROOT / 'central/secrets' / name
        shutil.copy2(target, saved / name)
        shutil.copyfile(BACKUP / 'central-keys' / name, target)
        os.chown(target, 10001, 10001)
        target.chmod(0o600)
    with dump.open('rb') as source:
        result = subprocess.run(['docker', 'exec', '-i', CONTAINER, 'pg_restore', '--clean', '--if-exists', '--exit-on-error', '--single-transaction',
                                 '-U', 'mw_beta_bootstrap', '-d', 'basework_production'], stdin=source, capture_output=True)
    if result.returncode:
        fd = os.open(ROOT / 'restore-error.log', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as f:
            f.write(result.stderr)
        raise RuntimeError('Восстановление не завершено; целевую БД сохранить для сверки, не повторять поверх')
    result = {'database': 'basework_production', 'backup_sha256': proof['sha256'],
              'users': int(sql('SELECT count(*) FROM ownership_user')),
              'active_admins': int(sql('SELECT count(*) FROM basework_administrator WHERE revoked_at IS NULL')),
              'confirmed_mfa': int(sql('SELECT count(*) FROM account_security_authenticator WHERE confirmed AND revoked_at IS NULL')),
              'next': 'Применить центральные миграции, проверить данные и отзыв прежних сессий'}
    with (ROOT / 'center-restored.json').open('x') as f:
        json.dump(result, f, indent=2)
    print(json.dumps(result))


if __name__ == '__main__':
    main()
