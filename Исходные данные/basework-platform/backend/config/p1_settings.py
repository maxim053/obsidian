"""Явный локальный профиль поверх неизменённого guard Marketplace."""
import os
from pathlib import Path
from django.core.exceptions import ImproperlyConfigured

PROFILE = os.environ.get('BASEWORK_PROFILE')
if PROFILE not in {'basework-local','basework-local-tls'}:
    raise ImproperlyConfigured('Неизвестный локальный профиль П1')
TLS_PROFILE = PROFILE == 'basework-local-tls'
EXPECTED = {
    'BASEWORK_PROFILE': PROFILE,
    'BASEWORK_P1_CLUSTER': 'basework-p1-20261102',
    'BASEWORK_SHELL_ORIGIN': 'https://shell.basework-p1.localhost:18712' if TLS_PROFILE else 'http://shell.basework-p1.localhost:18710',
    'BASEWORK_FAQ_ORIGIN': 'http://faq.basework-p1.localhost:18720',
    'BASEWORK_ROOMS_ORIGIN': 'http://rooms.basework-p1.localhost:18730',
    'ENVIRONMENT': 'beta',
    'DB_HOST': 'postgres', 'DB_PORT': '5432', 'DB_NAME': 'mw_beta',
}
for key, expected in EXPECTED.items():
    if os.environ.get(key) != expected:
        raise ImproperlyConfigured('Неверный параметр профиля П1: ' + key)
for key in ('BASEWORK_FAQ_URL','BASEWORK_ROOMS_URL','BASEWORK_ROOMS_KEY_FILE',
            'BASEWORK_PERSONAL_CONFIG_FILE','BASEWORK_OIDC_ENABLED'):
    if os.environ.get(key):
        raise ImproperlyConfigured('Внешний или прежний источник запрещён: ' + key)
if os.environ.get('BASEWORK_ROOMS_WRITES', '0') != '0':
    raise ImproperlyConfigured('Рабочая запись переговорок запрещена')
marker = Path('/run/basework-p1/manifest.json')
import json
if marker.is_symlink() or json.loads(marker.read_text()) != {
        'project':'basework-p1-20261102','synthetic_only':True}:
    raise ImproperlyConfigured('Нет подтверждения изолированного экземпляра П1')
from .settings import *  # noqa: F403

ALLOWED_HOSTS = ['localhost','127.0.0.1','testserver','shell.basework-p1.localhost']
SESSION_COOKIE_NAME = 'basework_p1_session'
SECURITY_TRUST_COOKIE = SESSION_COOKIE_NAME + '_trusted'
SESSION_COOKIE_SAMESITE = 'Strict'
LANGUAGE_CODE = 'ru-ru'
TIME_ZONE = 'Europe/Moscow'
# HTTP только loopback; парольные обработчики по-прежнему требуют HTTPS.
# Проверки настоящего входа используют HTTPS-запросы Django Client, без обхода MFA.

if TLS_PROFILE:
    CSRF_TRUSTED_ORIGINS = ['https://shell.basework-p1.localhost:18712']
