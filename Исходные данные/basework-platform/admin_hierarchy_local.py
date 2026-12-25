"""Отдельный синтетический экземпляр для проверки иерархии администраторов."""
import argparse
import json
import subprocess
import uuid
from pathlib import Path
import p2_local


INSTANCE = 'fresh'
RUN = p2_local.RUN / INSTANCE
PROJECT_FILE = RUN / 'admin-hierarchy-project.json'


def project():
    data = json.loads(PROJECT_FILE.read_text(encoding='utf-8'))
    name = data.get('project')
    if set(data) != {'project'} or not isinstance(name, str) or not name.startswith('basework-admin-hierarchy-'):
        raise RuntimeError('Не совпадает маркер экземпляра проверки')
    compose = json.loads((RUN / 'compose.json').read_text(encoding='utf-8'))
    if compose.get('name') != name:
        raise RuntimeError('Не совпадает имя изолированного проекта')
    return name


def prepare():
    if RUN.exists():
        raise RuntimeError('Каталог проверки уже существует, повторная подготовка запрещена')
    name = 'basework-admin-hierarchy-' + uuid.uuid4().hex[:12]
    for resource in ('container', 'volume', 'network'):
        found = subprocess.check_output(['docker', resource, 'ls', '--quiet', '--filter',
                                         'label=com.docker.compose.project=' + name], text=True).strip()
        if found:
            raise RuntimeError('Имя тестового проекта уже занято')
    p2_local.prepare(INSTANCE)
    path = RUN / 'compose.json'
    compose = json.loads(path.read_text(encoding='utf-8'))
    if compose.get('name') != p2_local.PROJECT + '-' + INSTANCE:
        raise RuntimeError('Не совпала исходная конфигурация П2')
    compose['name'] = name
    path.write_text(json.dumps(compose, ensure_ascii=False, indent=2), encoding='utf-8')
    PROJECT_FILE.write_text(json.dumps({'project': name}, ensure_ascii=False), encoding='utf-8')
    print('Подготовлен отдельный синтетический проект:', project())


def compose(*args):
    project()
    p2_local.compose(INSTANCE, *args)


def main():
    global INSTANCE, RUN, PROJECT_FILE
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['prepare', 'up', 'bootstrap', 'migrate', 'seed', 'check', 'stop', 'status'])
    parser.add_argument('--instance', choices=['fresh', 'upgrade'], default='fresh')
    args = parser.parse_args()
    INSTANCE = args.instance
    RUN = p2_local.RUN / INSTANCE
    PROJECT_FILE = RUN / 'admin-hierarchy-project.json'
    if args.action == 'prepare':
        prepare()
    elif args.action == 'up':
        compose('up', '-d', '--wait', 'postgres')
    elif args.action == 'stop':
        compose('stop')
    elif args.action == 'status':
        compose('ps', '--all')
    else:
        modules = {'bootstrap': ['-m', 'tools.p2_database', 'bootstrap'],
                   'migrate': ['-m', 'tools.p2_database', 'migrate'],
                   'seed': ['-m', 'tools.p2_seed'],
                   'check': ['-m', 'tools.admin_hierarchy_checks']}
        compose('run', '--rm', '--no-deps', 'worker', *modules[args.action])


if __name__ == '__main__':
    main()
