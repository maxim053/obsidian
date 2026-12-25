"""Точный локальный профиль П2 поверх прежнего guard, без рабочих источников."""
import json
import os
from pathlib import Path
from django.core.exceptions import ImproperlyConfigured

instance = os.environ.get('BASEWORK_P2_INSTANCE')
phase = os.environ.get('BASEWORK_P2_PHASE')
if os.environ.get('BASEWORK_PROFILE') != 'basework-p2' or instance not in {'fresh', 'upgrade', 'clean', 'night'} or phase not in {'p1', 'p2'}:
    raise ImproperlyConfigured('Неверный профиль П2')
for key in ('BASEWORK_FAQ_URL', 'BASEWORK_ROOMS_URL', 'BASEWORK_ROOMS_KEY_FILE',
            'BASEWORK_PERSONAL_CONFIG_FILE', 'BASEWORK_OIDC_ENABLED', 'BASEWORK_P1_CLUSTER'):
    if os.environ.get(key):
        raise ImproperlyConfigured('Внешняя или прежняя настройка запрещена: ' + key)
if os.environ.get('BASEWORK_ROOMS_WRITES', '0') != '0' or os.environ.get('ENVIRONMENT') != 'beta':
    raise ImproperlyConfigured('Рабочий профиль запрещён')
marker = Path('/run/basework-p2/manifest.json')
if marker.is_symlink() or json.loads(marker.read_text()) != {
        'project': 'basework-p2-20261102', 'instance': instance, 'synthetic_only': True}:
    raise ImproperlyConfigured('Нет маркера изолированного П2')
from .settings import *  # noqa: F403

CENTRAL_ENABLED = phase == 'p2'
if CENTRAL_ENABLED:
    INSTALLED_APPS += ['central']
ALLOWED_HOSTS = ['localhost', '127.0.0.1', 'testserver', 'shell.basework-p2.localhost']
SESSION_COOKIE_NAME = 'basework_p2_session'
SECURITY_TRUST_COOKIE = SESSION_COOKIE_NAME + '_trusted'
SESSION_COOKIE_SAMESITE = 'Strict'
LANGUAGE_CODE = 'ru-ru'
TIME_ZONE = 'Europe/Moscow'
CENTRAL_ORIGIN = 'https://shell.basework-p2.localhost:18812'
CENTRAL_ISSUER = CENTRAL_ORIGIN
CSRF_TRUSTED_ORIGINS = [CENTRAL_ORIGIN]
SECURE_PROXY_SSL_HEADER = None
DATA_UPLOAD_MAX_MEMORY_SIZE = 65536
