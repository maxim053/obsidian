"""Исправление/обновление только внутренних сертификатов синтетического П7."""
import datetime
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess

ROOT = Path('/opt/basework/stage-demo2026stage')


def command(*args):
    subprocess.run(args, check=True, capture_output=True)


def main():
    m = json.loads((ROOT / 'central/manifest.json').read_text())
    if m['deployment'] != 'stage' or m['synthetic_only'] is not True or m['instance'] != 'demo2026stage':
        raise RuntimeError('Не тот синтетический стенд')
    if subprocess.run(['git', '-C', str(ROOT), 'rev-parse', '--show-toplevel'], capture_output=True).returncode == 0:
        raise RuntimeError('Неожиданный Git-каталог')
    backup = ROOT / '.change-backups' / ('tls-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ'))
    ca = ROOT / 'private-ca'
    targets = [ca / 'ca.pem']
    targets += [ROOT / app / 'tls' / name for app in ('central', 'faq', 'rooms') for name in ('server.pem', 'leaf.pem', 'extensions.cnf')]
    for path in targets:
        dest = backup / path.relative_to(ROOT)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)
    command('openssl', 'req', '-x509', '-key', str(ca / 'ca-key.pem'), '-days', '365', '-subj', '/CN=BaseWork P7 internal CA',
            '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', str(ca / 'ca.new.pem'))
    for app in ('central', 'faq', 'rooms'):
        tls = ROOT / app / 'tls'
        ext = tls / 'extensions.new.cnf'
        with ext.open('x') as f:
            f.write('subjectAltName=DNS:' + app + '\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n')
        command('openssl', 'x509', '-req', '-in', str(tls / 'request.pem'), '-CA', str(ca / 'ca.new.pem'), '-CAkey', str(ca / 'ca-key.pem'),
                '-set_serial', str(secrets.randbits(128)), '-days', '90', '-extfile', str(ext), '-out', str(tls / 'leaf.new.pem'))
        command('openssl', 'verify', '-x509_strict', '-CAfile', str(ca / 'ca.new.pem'), '-verify_hostname', app, str(tls / 'leaf.new.pem'))
    os.replace(ca / 'ca.new.pem', ca / 'ca.pem')
    for app in ('central', 'faq', 'rooms'):
        tls = ROOT / app / 'tls'
        os.replace(tls / 'leaf.new.pem', tls / 'leaf.pem')
        os.replace(tls / 'extensions.new.cnf', tls / 'extensions.cnf')
        shutil.copyfile(ca / 'ca.pem', tls / 'server.pem')
        for name in ('leaf.pem', 'extensions.cnf', 'server.pem'):
            os.chown(tls / name, 10001, 10001)
    print('Три внутренних сертификата П7 прошли openssl -x509_strict; ключи не менялись и не выводились')


if __name__ == '__main__':
    main()
