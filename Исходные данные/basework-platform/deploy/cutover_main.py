"""Переключение основного адреса с проверкой источников и сохранением возврата."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request

ROOT = Path('/opt/basework/production-demo2026prod')
OLD_PG = 'basework-legacy-pg-01-postgres-1'
NEW_PG = 'basework-production-demo2026prod-postgres-1'
OLD_SERVICES = ['basework-legacy-pg-01-web-1', 'basework-legacy-pg-01-frontend-1']
GATEWAY = Path('/etc/basework-gateway/Caddyfile')
DOMAIN = 'basework.example.internal'
TABLES = ('ownership_user', 'accounts_accountcontact', 'account_security_authenticator',
          'account_security_recoverycode', 'basework_administrator', 'basework_applicationaccess', 'basework_identitybinding')


def run(*args, input=None):
    result = subprocess.run(args, input=input, capture_output=True)
    if result.returncode:
        raise RuntimeError('Команда завершилась с кодом ' + str(result.returncode) + ': ' + args[0])
    return result.stdout


def sql(container, database, query, role='mw_beta_bootstrap'):
    return run('docker', 'exec', container, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', role, '-d', database, '-At', '-c', query).decode().strip()


def hashes(container, database):
    return {table: sql(container, database,
        "SELECT encode(sha256(convert_to(coalesce(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text),''),'UTF8')),'hex') FROM public.\"" + table + '\" t') for table in TABLES}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_existing(path, body):
    # Bind-mount Caddy указывает на inode существующего файла.
    with path.open('wb') as out:
        out.write(body)
        out.flush()
        os.fsync(out.fileno())


def main():
    marker = json.loads((ROOT / 'central/manifest.json').read_text())
    if marker['deployment'] != 'production' or marker['synthetic_only'] is not False:
        raise RuntimeError('Не рабочий экземпляр')
    if (ROOT / 'cutover-applied.json').exists():
        raise RuntimeError('Переключение уже выполнялось; сначала проверить состояние')
    plan = json.loads((ROOT / 'gateway-change-proof.json').read_text())
    candidate = Path(plan['candidate'])
    if sha(GATEWAY) != plan['sha256_before'] or sha(candidate) != plan['sha256_after']:
        raise RuntimeError('Конфигурация изменена после проверки')
    if subprocess.run(['git', '-C', str(GATEWAY.parent), 'rev-parse', '--show-toplevel'], capture_output=True).returncode == 0:
        raise RuntimeError('Конфигурация неожиданно находится в Git')
    if (ROOT / 'faq/document/owner').read_text().strip() != 'candidate' or (ROOT / 'rooms/write-mode').read_text() != 'disabled':
        raise RuntimeError('Новый экземпляр уже принимает предметные записи')
    target_hashes = hashes(NEW_PG, 'basework_production')
    if hashes(OLD_PG, 'mw_beta') != target_hashes:
        raise RuntimeError('Аккаунты или права источника изменились после переноса')
    old_faq = Path('/opt/legacy-faq/data.json')
    if sha(old_faq) != sha(ROOT / 'faq/document/data.json'):
        raise RuntimeError('FAQ обновился после переноса; нужен свежий импорт')
    for name in OLD_SERVICES:
        state = json.loads(run('docker', 'inspect', name))[0]
        if state['State']['Status'] != 'running':
            raise RuntimeError('Исходное состояние старого сервиса изменилось')
    if run('systemctl', 'is-active', 'faq-dashboard.service').decode().strip() != 'active':
        raise RuntimeError('Исходный FAQ не активен')
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    backup = Path('/var/backups/basework') / ('basework-cutover-' + stamp)
    backup.mkdir(mode=0o700)
    shutil.copy2(GATEWAY, backup / 'Caddyfile')
    (backup / 'Caddyfile').chmod(0o600)
    old_gateway = GATEWAY.read_bytes()
    proof = {'started_at': stamp, 'backup': str(backup), 'gateway_before': plan['sha256_before'],
             'gateway_after': plan['sha256_after'], 'old_rooms_unchanged': True, 'writes_enabled': False}
    source_stopped = route_applied = False
    try:
        source_stopped = True
        run('docker', 'stop', '--time', '20', *OLD_SERVICES)
        run('systemctl', 'stop', 'faq-dashboard.service')
        if hashes(OLD_PG, 'mw_beta') != target_hashes or sha(old_faq) != sha(ROOT / 'faq/document/data.json'):
            raise RuntimeError('Источник изменился перед остановкой; переключение отменено')
        faq_backup = backup / 'faq-final'
        faq_backup.mkdir(mode=0o700)
        shutil.copy2(old_faq, faq_backup / 'data.json')
        (faq_backup / 'data.json').chmod(0o600)
        shutil.copytree('/opt/legacy-faq/backups', faq_backup / 'history')
        for item in (faq_backup / 'history').rglob('*'):
            item.chmod(0o700 if item.is_dir() else 0o600)
        # Старые сессии не должны ожить и при возврате прежнего кода.
        sql(OLD_PG, 'mw_beta', "BEGIN; UPDATE account_security_accountsession SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL; "
            "UPDATE account_security_trusteddevice SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL; "
            "UPDATE account_security_exportpermit SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL; "
            "UPDATE account_security_accountsecurity SET version=version+1; COMMIT;", role='mw_beta_migrator')
        dump = backup / 'central-final.dump'
        with dump.open('xb') as out:
            result = subprocess.run(['docker', 'exec', OLD_PG, 'pg_dump', '-U', 'mw_beta_bootstrap', '-d', 'mw_beta', '-Fc'], stdout=out, stderr=subprocess.PIPE)
            if result.returncode:
                raise RuntimeError('Не выполнен финальный pg_dump')
        dump.chmod(0o600)
        write_existing(GATEWAY, candidate.read_bytes())
        route_applied = True
        run('docker', 'exec', 'edge-gateway', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile')
        checks = []
        for host, path in [(DOMAIN, '/api/v1/health/ready'), ('faq.' + DOMAIN, '/health'), ('rooms.' + DOMAIN, '/health')]:
            last = None
            for attempt in range(6):
                try:
                    with urllib.request.urlopen('https://' + host + path, timeout=5) as response:
                        value = json.load(response)
                        if response.status != 200 or value.get('status') not in {'ok', 'ready'}:
                            raise RuntimeError('Сервис не готов')
                    checks.append({'host': host, 'http': 200, 'tls_verified': True})
                    last = None
                    break
                except Exception as error:
                    last = type(error).__name__
                    time.sleep(2)
            if last:
                raise RuntimeError('Публичный HTTPS не готов: ' + host + ' (' + last + ')')
        with urllib.request.urlopen('https://' + DOMAIN + '/auth/basework/login', timeout=10) as response:
            if b'login-brand' not in response.read():
                raise RuntimeError('На основном адресе не новая страница входа')
        proof.update(status='APPLIED', public_checks=checks, faq_sha256=sha(faq_backup / 'data.json'),
                     central_final_sha256=sha(dump), completed_at=datetime.datetime.now(datetime.timezone.utc).isoformat())
        with (ROOT / 'cutover-applied.json').open('x') as out:
            json.dump(proof, out, indent=2)
        print(json.dumps(proof))
    except Exception as error:
        safe = hashes(NEW_PG, 'basework_production') == target_hashes and sql(NEW_PG, 'basework_production', 'SELECT value FROM central_revision WHERE id=1') == '1'
        if safe:
            if route_applied:
                write_existing(GATEWAY, old_gateway)
                run('docker', 'exec', 'edge-gateway', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile')
            if source_stopped:
                run('docker', 'start', *OLD_SERVICES)
                run('systemctl', 'start', 'faq-dashboard.service')
        proof.update(status='FAILED', reason=str(error), rollback_completed=safe, new_data_preserved=True)
        with (backup / 'failed.json').open('x') as out:
            json.dump(proof, out, indent=2)
        print(json.dumps(proof))
        raise SystemExit(1)


if __name__ == '__main__':
    main()
