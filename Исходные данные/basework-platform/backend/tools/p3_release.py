"""Проверяемый синтетический выпуск П3 через подготовку и настоящее административное API."""
import argparse
import json
import re
import shutil
import time
from copy import deepcopy


def prepare_release(version, *, without_draft=False):
    import django
    django.setup()
    from django.db import connection
    from central.models import Application
    from central.registry import prepare
    from tools.p3_database import RUN, verify
    verify(connection, 'mw_beta_migrator')
    manifest = deepcopy(Application.objects.get(pk='faq').manifest)
    manifest['ui_release'] = version
    if without_draft:
        manifest['routes'].remove('/draft')
    item = prepare(manifest)
    value = {'prepared': str(item.pk), 'digest': item.digest, 'version': version}
    (RUN / ('release-prepared-' + version + '.json')).write_text(json.dumps(value), encoding='utf-8')
    print('Подготовлен синтетический выпуск FAQ ' + version)


def activate_release(version):
    from tools.p3_network import ROOT, RUN, Scenario
    prepared = json.loads((RUN / ('release-prepared-' + version + '.json')).read_text())
    if prepared.pop('version') != version:
        raise RuntimeError('Версия подготовки не совпала')
    scenario = Scenario('release-' + version)
    client = scenario.login('main')
    app = next(a for a in client.state()['applications'] if a['id'] == 'faq')
    if app['manifest']['ui_release'] == version:
        raise RuntimeError('Выпуск уже активен; повтор не выполнен')
    path = ROOT.parent / 'basework-faq/runtime/p3/release.json'
    instance = json.loads((path.parent / 'instance.json').read_text())
    if instance != {'project': 'basework-p3-20261103', 'application': 'faq', 'synthetic_only': True}:
        raise RuntimeError('Неверный экземпляр приложения')
    status, result = client.change('activate', {'application': 'faq', **prepared,
        'registration_revision': app['revision'], 'enabled': True})
    scenario.check(status == 200, 'Настоящее API активировало FAQ ' + version, status_code=status)
    shutil.copy2(path, path.with_name('release-' + str(time.time_ns()) + '.bak'))
    path.write_text(json.dumps({'version': version, 'contract': 1, 'mode': 'normal'}), encoding='utf-8')
    scenario.check(next(a for a in client.state()['applications'] if a['id'] == 'faq')['manifest']['ui_release'] == version,
                   'Активная версия подтверждена чтением API')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['prepare', 'prepare-without-draft', 'activate'])
    parser.add_argument('version')
    args = parser.parse_args()
    if not re.fullmatch(r'1\.\d+\.\d+', args.version):
        raise SystemExit('Требуется совместимая версия 1.x.x')
    if args.action == 'activate':
        activate_release(args.version)
    else:
        prepare_release(args.version, without_draft=args.action == 'prepare-without-draft')
