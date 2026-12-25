"""Изолированный П3: новые хранилища, существующие образы, без изменения П1."""
import argparse
import base64
import json
import secrets
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUN = ROOT / 'runtime/p3'
PROJECT = 'basework-p3-20261103'
P4 = False
P5 = False


def prepare(instance):
    run = RUN / instance
    if run.exists():
        raise SystemExit('Экземпляр уже существует; повторная подготовка запрещена')
    pins = json.loads((ROOT / 'toolchain.json').read_text())
    for kind in ('python', 'postgres'):
        actual = subprocess.check_output(['docker', 'image', 'inspect', '--format', '{{.Id}}', pins[kind]], text=True).strip()
        if actual != pins[kind]:
            raise SystemExit('Нет закреплённого локального образа')
    run.mkdir(parents=True)
    keydir = run / 'secrets'
    keydir.mkdir()
    for name in ('db_bootstrap_password', 'db_migrator_password', 'db_web_password', 'django_secret_key'):
        (keydir / name).write_text(secrets.token_urlsafe(48), encoding='utf-8')
    (keydir / 'mfa_encryption_key').write_bytes(base64.urlsafe_b64encode(secrets.token_bytes(32)))
    (keydir / 'isolation_signing_key').write_bytes(secrets.token_bytes(32))
    marker = {'project': PROJECT, 'instance': instance, 'synthetic_only': True}
    (run / 'manifest.json').write_text(json.dumps(marker))
    env = {
        'BASEWORK_PROFILE': PROJECT.rsplit('-', 1)[0], 'BASEWORK_P3_INSTANCE': instance,
        'BASEWORK_P3_PHASE': 'p3', 'ENVIRONMENT': 'beta', 'PROCESS_MODE': 'migrate',
        'DB_HOST': 'postgres', 'DB_PORT': '5432', 'DB_NAME': 'mw_beta', 'DB_USER': 'mw_beta_migrator',
        'DB_PASSWORD_FILE': '/run/secrets/db_migrator_password',
        'DJANGO_SECRET_KEY_FILE': '/run/secrets/django_secret_key',
        'MFA_ENCRYPTION_KEY_FILE': '/run/secrets/mfa_encryption_key',
        'ISOLATION_KEY_FILE': '/run/secrets/isolation_signing_key',
        'DJANGO_SETTINGS_MODULE': 'config.p3_settings', 'PYTHONPATH': '/workspace/backend',
        'PYTHONDONTWRITEBYTECODE': '1', 'PYTHONUNBUFFERED': '1',
    }
    worker = {'image': pins['python'], 'pull_policy': 'never', 'working_dir': '/workspace/backend',
              'entrypoint': ['python'], 'environment': env, 'networks': ['isolated'],
              'volumes': [str(ROOT / 'backend') + ':/workspace/backend:ro',
                          str(keydir) + ':/run/secrets:ro', str(run) + ':/run/basework-p3']}
    mounts = [str(ROOT / 'backend') + ':/workspace/backend:ro',
              str(run / 'manifest.json') + ':/run/basework-p3/manifest.json:ro']
    mounts += [str(keydir / name) + ':/run/secrets/' + name + ':ro' for name in (
        'db_web_password', 'django_secret_key', 'mfa_encryption_key', 'isolation_signing_key')]
    tls = Path.home() / 'AppData/Local/BaseWork/https' if P5 else run / 'tls'
    mounts += [str(tls) + ':/run/tls:ro', str(run / 'dist' if P4 or P5 else ROOT / 'frontend/dist') + ':/workspace/frontend-dist:ro']
    web = {**worker, 'volumes': mounts, 'environment': {**env, 'PROCESS_MODE': 'web',
           'DB_USER': 'mw_beta_web', 'DB_PASSWORD_FILE': '/run/secrets/db_web_password'},
           'entrypoint': ['gunicorn'], 'command': ['config.wsgi:application', '--bind', '0.0.0.0:8000',
           '--workers', '2', '--threads', '4', '--certfile', '/run/tls/server.pem',
           '--keyfile', '/run/tls/server-key.pem', '--access-logfile', '/dev/null'],
           'ports': ['127.0.0.1:' + ('19113' if P5 else '19013' if P4 else {'fresh':'18913','upgrade':'18914','clean':'18915','night':'18916'}[instance]) + ':8000'],
           'networks': ['isolated', 'loopback']}
    if instance == 'fresh': web['ports'].append('127.0.0.1:' + ('19112' if P5 else '19012' if P4 else '18912') + ':8000')
    compose = {'name': PROJECT + '-' + instance, 'services': {
        'postgres': {'image': pins['postgres'], 'pull_policy': 'never',
            'environment': {'POSTGRES_DB': 'mw_beta', 'POSTGRES_USER': 'mw_beta_bootstrap',
                            'POSTGRES_PASSWORD_FILE': '/run/secrets/db_bootstrap_password'},
            'volumes': ['pgdata:/var/lib/postgresql/data', str(keydir / 'db_bootstrap_password') + ':/run/secrets/db_bootstrap_password:ro'],
            'command': ['postgres', '-c', 'cluster_name=' + PROJECT + '-' + instance],
            'healthcheck': {'test': ['CMD-SHELL', 'pg_isready -U mw_beta_bootstrap -d mw_beta'],
                            'interval': '2s', 'timeout': '3s', 'retries': 25}, 'networks': ['isolated']},
        'worker': worker, 'web': web}, 'networks': {'isolated': {'internal': True}, 'loopback': {}},
        'volumes': {'pgdata': {'labels': {'basework.purpose': PROJECT + '-' + instance}}}}
    (run / 'compose.json').write_text(json.dumps(compose, ensure_ascii=False, indent=2), encoding='utf-8')
    print('Подготовлен новый синтетический экземпляр ' + instance + '; секреты не выводятся')


def compose(instance, *args):
    run = RUN / instance
    if json.loads((run / 'manifest.json').read_text()) != {'project': PROJECT, 'instance': instance, 'synthetic_only': True}:
        raise SystemExit('Маркер экземпляра не совпал')
    return subprocess.run(['docker', 'compose', '-f', str(run / 'compose.json'), *args], check=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['prepare', 'up', 'bootstrap', 'migrate-p2', 'migrate', 'certificate', 'run', 'stop', 'worker'])
    parser.add_argument('--instance', choices=['fresh', 'upgrade'], default='fresh')
    parser.add_argument('--stage', choices=['p3', 'p4', 'p5'], default='p3')
    args, extra = parser.parse_known_args()
    if args.stage == 'p5':
        if args.instance != 'fresh' or args.action in {'migrate-p2', 'certificate'}:
            raise SystemExit('П5 использует отдельный fresh и существующий HTTPS')
        P5, RUN, PROJECT = True, ROOT / 'runtime/p5', 'basework-p5-20261106'
    if args.stage == 'p4':
        if args.instance != 'fresh' or args.action in {'migrate-p2', 'certificate'}:
            raise SystemExit('Для П4 предусмотрен один отдельный экземпляр и заранее подготовленный TLS')
        P4, RUN, PROJECT = True, ROOT / 'runtime/p4', 'basework-p4-20261105'
    if args.action == 'prepare':
        prepare(args.instance)
    elif args.action == 'up':
        compose(args.instance, 'up', '-d', '--wait', 'postgres')
    elif args.action == 'run':
        compose(args.instance, 'up', '-d', '--no-deps', 'web')
    elif args.action == 'stop':
        compose(args.instance, 'stop')
    else:
        phase = ['-e', 'BASEWORK_P3_PHASE=p2'] if args.action == 'migrate-p2' else []
        command = extra if args.action == 'worker' else ['-m', 'tools.p3_certificate'] if args.action == 'certificate' else ['-m', 'tools.p3_database', args.action]
        compose(args.instance, 'run', '--rm', '--no-deps', *phase, 'worker', *command)
