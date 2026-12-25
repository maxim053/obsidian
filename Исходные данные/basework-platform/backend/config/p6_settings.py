"""Отдельные адреса П6 поверх штатного beta-guard и прежней SQL-изоляции."""
import json
import os
from pathlib import Path
from django.core.exceptions import ImproperlyConfigured

instance = os.environ.get('BASEWORK_P6_INSTANCE')
if os.environ.get('BASEWORK_PROFILE') != 'basework-p6' or instance not in {'fresh', 'restored'}:
    raise ImproperlyConfigured('Неверный профиль П6')
for key in ('BASEWORK_FAQ_URL', 'BASEWORK_ROOMS_URL', 'BASEWORK_ROOMS_KEY_FILE',
            'BASEWORK_PERSONAL_CONFIG_FILE', 'BASEWORK_OIDC_ENABLED', 'BASEWORK_P1_CLUSTER'):
    if os.environ.get(key):
        raise ImproperlyConfigured('Внешняя или прежняя настройка запрещена: '+key)
if os.environ.get('BASEWORK_ROOMS_WRITES', '0') != '0' or os.environ.get('ENVIRONMENT') != 'beta':
    raise ImproperlyConfigured('Рабочий профиль запрещён')
marker = Path('/run/basework-p6/manifest.json')
if marker.is_symlink() or json.loads(marker.read_text()) != {
        'project':'basework-p6-20261106', 'instance':instance, 'synthetic_only':True}:
    raise ImproperlyConfigured('Нет маркера изолированного П6')

from .settings import *  # noqa: F403

CENTRAL_ENABLED = True
INSTALLED_APPS += ['central']
ALLOWED_HOSTS = ['localhost', '127.0.0.1', 'testserver', 'shell.basework-p4.localhost']
SESSION_COOKIE_NAME = 'basework_p6_'+instance+'_session'
CSRF_COOKIE_NAME = 'basework_p6_'+instance+'_csrf'
SECURITY_TRUST_COOKIE = SESSION_COOKIE_NAME+'_trusted'
CENTRAL_BROWSER_COOKIE = 'basework_p6_'+instance+'_browser'
SESSION_COOKIE_SAMESITE = 'Strict'
LANGUAGE_CODE = 'ru-ru'
TIME_ZONE = 'Europe/Moscow'
CENTRAL_ORIGIN = 'https://shell.basework-p4.localhost:'+('19212' if instance=='fresh' else '19312')
CENTRAL_ISSUER = CENTRAL_ORIGIN
CSRF_TRUSTED_ORIGINS = [CENTRAL_ORIGIN]
SECURE_PROXY_SSL_HEADER = None
DATA_UPLOAD_MAX_MEMORY_SIZE = 65536
CENTRAL_EMBED_ENABLED = True
FRONTEND_DIST = Path('/workspace/frontend-dist')
