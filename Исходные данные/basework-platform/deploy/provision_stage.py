"""Создание только нового П7: источники и рабочие сервисы не изменяются."""
import argparse
import base64
import datetime
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess

POSTGRES = 'sha256:858bb5e98eed02eb8cafbcdc007f9a65d1b613972028944a8ec2133ccaf80d27'
CADDY = 'sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f'


def write(path, value, public=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644 if public else 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(value if isinstance(value, bytes) else value.encode('utf-8'))


def js(path, value):
    write(path, json.dumps(value, ensure_ascii=False, indent=2))


def command(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def provision(deployment, instance):
    if (deployment, instance) not in {('stage', 'demo2026stage'), ('production', 'demo2026prod')}:
        raise RuntimeError('Неизвестный серверный экземпляр')
    project = 'basework-' + deployment + '-' + instance
    target = Path('/opt/basework') / (deployment + '-' + instance)
    domain = ('basework-test.' if deployment == 'stage' else 'basework.') + 'example.internal'
    database = 'basework_' + deployment
    subnet = '172.31.120.0/28' if deployment == 'stage' else '172.31.121.0/28'
    gateway = '172.31.120.2' if deployment == 'stage' else '172.31.121.2'
    proxy_ip = '172.31.120.3' if deployment == 'stage' else '172.31.121.3'
    p = argparse.ArgumentParser()
    for name in ('platform', 'faq', 'rooms', 'proxy'):
        p.add_argument('--' + name + '-image', required=True)
    args = p.parse_args()
    if os.geteuid() != 0 or target.exists() or target.is_symlink():
        raise RuntimeError('Нужен root и новый отдельный каталог П7')
    images = {name: getattr(args, name + '_image') for name in ('platform', 'faq', 'rooms', 'proxy')}
    images.update(postgres=POSTGRES)
    for image in images.values():
        if not image.startswith('sha256:') or len(image) != 71:
            raise RuntimeError('Нужен неизменяемый идентификатор локального образа')
        command('docker', 'image', 'inspect', image)
    networks = json.loads(subprocess.check_output(['docker', 'network', 'inspect', *subprocess.check_output(['docker', 'network', 'ls', '-q'], text=True).split()]))
    import ipaddress
    edge = ipaddress.ip_network(subnet)
    for net in networks:
        for item in net['IPAM'].get('Config') or []:
            if item.get('Subnet') and edge.overlaps(ipaddress.ip_network(item['Subnet'])):
                raise RuntimeError('Сеть П7 уже занята')
    target.mkdir(parents=True, mode=0o700)
    central = target / 'central'
    keydir = central / 'secrets'
    for name in ('db_bootstrap_password', 'db_migrator_password', 'db_web_password', 'django_secret_key'):
        write(keydir / name, secrets.token_urlsafe(48))
    write(keydir / 'mfa_encryption_key', base64.urlsafe_b64encode(secrets.token_bytes(32)))
    write(keydir / 'isolation_signing_key', secrets.token_bytes(32))
    origins = {'central': 'https://' + domain, 'faq': 'https://faq.' + domain, 'rooms': 'https://rooms.' + domain}
    js(central / 'manifest.json', {'deployment': deployment, 'instance': instance, 'synthetic_only': deployment == 'stage', 'origins': origins})
    ca = target / 'private-ca'
    ca.mkdir(mode=0o700)
    command('openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '365', '-subj', '/CN=BaseWork ' + deployment + ' internal CA',
            '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
            '-keyout', str(ca / 'ca-key.pem'), '-out', str(ca / 'ca.pem'))
    for app in ('central', 'faq', 'rooms'):
        run = target / app
        tls = run / 'tls'
        tls.mkdir(parents=True, exist_ok=True)
        write(tls / 'server.pem', (ca / 'ca.pem').read_bytes(), public=True)
        command('openssl', 'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + app,
                '-keyout', str(tls / 'leaf-key.pem'), '-out', str(tls / 'request.pem'))
        write(tls / 'extensions.cnf', 'subjectAltName=DNS:' + app + '\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n')
        command('openssl', 'x509', '-req', '-in', str(tls / 'request.pem'), '-CA', str(ca / 'ca.pem'), '-CAkey', str(ca / 'ca-key.pem'),
                '-set_serial', str(secrets.randbits(128)), '-days', '90', '-extfile', str(tls / 'extensions.cnf'), '-out', str(tls / 'leaf.pem'))
        if app != 'central':
            js(run / 'instance.json', {'application': app, 'deployment': deployment, 'synthetic_only': deployment == 'stage'})
            js(run / 'trust.json', {'application': app, 'origin': origins[app], 'issuer': origins['central'],
                                  'center': 'https://central:8443', 'credential_id': '', 'service_key': secrets.token_urlsafe(32)})
            (run / 'data').mkdir()
    write(target / 'rooms/write-mode', 'disabled')
    # Рабочий документ появится только через отдельный проверяемый import-empty.
    if deployment == 'stage':
        js(target / 'faq/document/data.json', {'version': 1, 'updatedAt': '2026-11-06T00:00:00Z', 'people': [], 'items': []})
        write(target / 'faq/document/owner', 'candidate')
    env = {'BASEWORK_PROFILE': 'basework-server', 'ENVIRONMENT': database, 'PROCESS_MODE': 'web',
           'DB_HOST': 'postgres', 'DB_PORT': '5432', 'DB_NAME': database, 'DB_USER': 'mw_beta_web',
           'DB_PASSWORD_FILE': '/run/secrets/db_web_password', 'DJANGO_SECRET_KEY_FILE': '/run/secrets/django_secret_key',
           'MFA_ENCRYPTION_KEY_FILE': '/run/secrets/mfa_encryption_key', 'ISOLATION_KEY_FILE': '/run/secrets/isolation_signing_key',
           'DJANGO_SETTINGS_MODULE': 'config.server_settings'}
    base = {'pull_policy': 'never', 'restart': 'unless-stopped', 'read_only': True, 'tmpfs': ['/tmp:rw,nosuid,noexec,size=64m'],
            'security_opt': ['no-new-privileges:true'], 'cap_drop': ['ALL'], 'pids_limit': 128, 'cpus': 1.5, 'mem_limit': '768m'}
    def tls_args(path):
        return ['--bind', '0.0.0.0:8443', '--workers', '2', '--threads', '4', '--timeout', '20', '--access-logfile', '/dev/null',
                '--error-logfile', '-', '--certfile', path + '/leaf.pem', '--keyfile', path + '/leaf-key.pem']
    mounts = [str(central / 'manifest.json') + ':/run/basework-server/manifest.json:ro', str(central / 'tls') + ':/run/tls:ro']
    mounts += [str(keydir / name) + ':/run/secrets/' + name + ':ro' for name in ('db_web_password', 'django_secret_key', 'mfa_encryption_key', 'isolation_signing_key')]
    services = {'postgres': {'image': POSTGRES, 'pull_policy': 'never', 'restart': 'unless-stopped', 'mem_limit': '1536m', 'cpus': 2,
                'environment': {'POSTGRES_DB': database, 'POSTGRES_USER': 'mw_beta_bootstrap', 'POSTGRES_PASSWORD_FILE': '/run/secrets/db_bootstrap_password'},
                'command': ['postgres', '-c', 'cluster_name=' + project, '-c', 'max_connections=80'],
                'volumes': ['pgdata:/var/lib/postgresql/data', str(keydir / 'db_bootstrap_password') + ':/run/secrets/db_bootstrap_password:ro'],
                'networks': ['database'], 'healthcheck': {'test': ['CMD', 'pg_isready', '-U', 'mw_beta_bootstrap', '-d', database], 'interval': '2s', 'timeout': '3s', 'retries': 30}},
        'central': {**base, 'image': images['platform'], 'environment': env, 'volumes': mounts, 'networks': ['database', 'applications'],
                    'command': ['config.wsgi:application', *tls_args('/run/tls')]},
        'operator': {**base, 'restart': 'no', 'profiles': ['operator'], 'image': images['platform'], 'entrypoint': ['python'],
                    'environment': {**env, 'PROCESS_MODE': 'migrate', 'DB_USER': 'mw_beta_migrator', 'DB_PASSWORD_FILE': '/run/secrets/db_migrator_password'},
                    'volumes': [str(central) + ':/run/basework-server', str(keydir) + ':/run/secrets:ro'], 'networks': ['database']}}
    for app in ('faq', 'rooms'):
        services[app] = {**base, 'image': images[app], 'volumes': [str(target / app) + ':/run/basework-app'], 'networks': ['applications'],
                         'command': ['server_runtime:create_application()', *tls_args('/run/basework-app/tls')]}
    proxy = '{\n admin off\n auto_https off\n}\n:8080 {\n @gateway remote_ip ' + gateway + '\n handle @gateway {\n'
    for app in ('central', 'faq', 'rooms'):
        proxy += '  @' + app + ' host ' + origins[app][8:] + '\n  handle @' + app + ' {\n'
        proxy += '   reverse_proxy https://' + app + ':8443 {\n    transport http {\n     tls_trust_pool file /run/ca.pem\n     dial_timeout 3s\n     response_header_timeout 10s\n    }\n   }\n  }\n'
    proxy += '  respond 404\n }\n respond 403\n}\n'
    write(target / 'Caddyfile', proxy, public=True)
    services['proxy'] = {**base, 'image': images['proxy'], 'user': '10001:10001', 'entrypoint': ['caddy'], 'command': ['run', '--config', '/etc/caddy/Caddyfile'],
                         'volumes': [str(target / 'Caddyfile') + ':/etc/caddy/Caddyfile:ro', str(ca / 'ca.pem') + ':/run/ca.pem:ro'],
                         'networks': {'applications': {}, 'edge': {'ipv4_address': proxy_ip}}}
    compose = {'name': project, 'services': services, 'networks': {'database': {'internal': True}, 'applications': {'internal': True},
               'edge': {'name': project + '-edge', 'internal': True, 'ipam': {'config': [{'subnet': subnet}]}}},
               'volumes': {'pgdata': {'labels': {'basework.purpose': project}}}}
    js(target / 'compose.json', compose)
    for app in ('central', 'faq', 'rooms'):
        for item in [target / app, *(target / app).rglob('*')]:
            os.chown(item, 10001, 10001)
            if item.is_dir(): item.chmod(0o700)
    for item in ca.iterdir(): item.chmod(0o644 if item.name == 'ca.pem' else 0o600)
    print(json.dumps({'project': project, 'target': str(target), 'images': images, 'writes': 'disabled', 'created_at': datetime.datetime.now(datetime.timezone.utc).isoformat()}))


if __name__ == '__main__':
    provision('stage', 'demo2026stage')
