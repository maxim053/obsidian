"""Отдельный серверный профиль; локальный beta-guard остаётся без изменений."""
import json
import re
from pathlib import Path
from .guard import ConfigurationError, DISABLED, FORBIDDEN

MANIFEST = Path('/run/basework-server/manifest.json')
DOMAIN = 'example.internal'


def validate_manifest(value):
    if type(value) is not dict or set(value) != {'deployment', 'instance', 'synthetic_only', 'origins'}:
        raise ConfigurationError('Неверные поля серверного паспорта')
    mode = value['deployment']
    if mode not in {'stage', 'production'} or value['synthetic_only'] is not (mode == 'stage'):
        raise ConfigurationError('Данные не соответствуют серверному профилю')
    if not isinstance(value['instance'], str) or not re.fullmatch(r'[a-z0-9]{8,32}', value['instance']):
        raise ConfigurationError('Неверный идентификатор экземпляра')
    host = ('basework-test.' if mode == 'stage' else 'basework.') + DOMAIN
    expected = {'central': 'https://' + host, 'faq': 'https://faq.' + host, 'rooms': 'https://rooms.' + host}
    if value['origins'] != expected:
        raise ConfigurationError('Адреса смешивают серверные экземпляры')
    return value


def read_manifest():
    if MANIFEST.is_symlink():
        raise ConfigurationError('Ссылка вместо серверного паспорта')
    return validate_manifest(json.loads(MANIFEST.read_text('utf-8')))


def validate(env, manifest=None):
    marker = read_manifest() if manifest is None else validate_manifest(manifest)
    name = 'basework_' + marker['deployment']
    mode = env.get('PROCESS_MODE')
    if env.get('BASEWORK_PROFILE') != 'basework-server' or env.get('ENVIRONMENT') != name or mode not in {'web', 'migrate'}:
        raise ConfigurationError('Неверный серверный профиль или процесс')
    if any(env.get(k, 'false') != 'false' for k in DISABLED) or any(env.get(k) for k in FORBIDDEN):
        raise ConfigurationError('Внешние интеграции запрещены')
    legacy = ('BASEWORK_FAQ_URL', 'BASEWORK_ROOMS_URL', 'BASEWORK_ROOMS_KEY_FILE',
              'BASEWORK_PERSONAL_CONFIG_FILE', 'BASEWORK_OIDC_ENABLED', 'BASEWORK_P1_CLUSTER',
              'BASEWORK_P2_INSTANCE', 'BASEWORK_P3_INSTANCE', 'BASEWORK_P6_INSTANCE')
    if any(env.get(k) for k in legacy) or env.get('BASEWORK_ROOMS_WRITES', '0') != '0':
        raise ConfigurationError('Локальный профиль или прежний мост запрещён')
    # Имена ролей входят в принятый SQL-контракт. Изоляция задаётся отдельным кластером и базой.
    expected = {'DB_HOST': 'postgres', 'DB_PORT': '5432', 'DB_NAME': name,
                'DB_USER': 'mw_beta_migrator' if mode == 'migrate' else 'mw_beta_web',
                'DB_PASSWORD_FILE': '/run/secrets/db_' + ('migrator' if mode == 'migrate' else 'web') + '_password',
                'DJANGO_SECRET_KEY_FILE': '/run/secrets/django_secret_key'}
    if any(env.get(k) != v for k, v in expected.items()):
        raise ConfigurationError('База, роль или секрет не соответствуют процессу')
    return {'environment': name, 'mode': mode, 'server_instance': marker['instance'], **expected}
