"""Точный локальный профиль П3 поверх прежнего guard, без рабочих источников."""
import json
import os
from pathlib import Path
from django.core.exceptions import ImproperlyConfigured

instance = os.environ.get('BASEWORK_P3_INSTANCE')
phase = os.environ.get('BASEWORK_P3_PHASE')
p4 = os.environ.get('BASEWORK_PROFILE') == 'basework-p4'
p5 = os.environ.get('BASEWORK_PROFILE') == 'basework-p5'
if (p4 or p5) and (instance, phase) != ('fresh', 'p3'):
    raise ImproperlyConfigured('Неверный стенд П4')
if os.environ.get('BASEWORK_PROFILE') not in {'basework-p3', 'basework-p4', 'basework-p5'} or instance not in {'fresh', 'upgrade'} or phase not in {'p2', 'p3'}:
    raise ImproperlyConfigured('Неверный профиль П3')
for key in ('BASEWORK_FAQ_URL', 'BASEWORK_ROOMS_URL', 'BASEWORK_ROOMS_KEY_FILE',
            'BASEWORK_PERSONAL_CONFIG_FILE', 'BASEWORK_OIDC_ENABLED', 'BASEWORK_P1_CLUSTER'):
    if os.environ.get(key):
        raise ImproperlyConfigured('Внешняя или прежняя настройка запрещена: ' + key)
if os.environ.get('BASEWORK_ROOMS_WRITES', '0') != '0' or os.environ.get('ENVIRONMENT') != 'beta':
    raise ImproperlyConfigured('Рабочий профиль запрещён')
marker = Path('/run/basework-p3/manifest.json')
if marker.is_symlink() or json.loads(marker.read_text()) != {
        'project': 'basework-p5-20261106' if p5 else 'basework-p4-20261105' if p4 else 'basework-p3-20261103', 'instance': instance, 'synthetic_only': True}:
    raise ImproperlyConfigured('Нет маркера изолированного П3')
from .settings import *  # noqa: F403

CENTRAL_ENABLED = True
if CENTRAL_ENABLED:
    INSTALLED_APPS += ['central']
ALLOWED_HOSTS = ['localhost', '127.0.0.1', 'testserver', 'shell.basework-p4.localhost' if p4 or p5 else 'shell.basework-p3.localhost']
SESSION_COOKIE_NAME = 'basework_p5_session' if p5 else 'basework_p4_session' if p4 else 'basework_p3_session'
SECURITY_TRUST_COOKIE = SESSION_COOKIE_NAME + '_trusted'
SESSION_COOKIE_SAMESITE = 'Strict'
LANGUAGE_CODE = 'ru-ru'
TIME_ZONE = 'Europe/Moscow'
CENTRAL_ORIGIN = 'https://shell.basework-p4.localhost:19112' if p5 else 'https://shell.basework-p4.localhost:19012' if p4 else 'https://shell.basework-p3.localhost:18912'
CENTRAL_ISSUER = CENTRAL_ORIGIN
CSRF_TRUSTED_ORIGINS = [CENTRAL_ORIGIN]
SECURE_PROXY_SSL_HEADER = None
DATA_UPLOAD_MAX_MEMORY_SIZE = 65536

CENTRAL_EMBED_ENABLED = phase == 'p3'
FRONTEND_DIST = Path('/workspace/frontend-dist')
