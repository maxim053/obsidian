"""Платформа на отдельных серверных адресах, с реальным TLS до приложения."""
from pathlib import Path
from .server_guard import read_manifest
from .settings import *  # noqa: F403

SERVER_MANIFEST = read_manifest()
CENTRAL_ENABLED = True
CENTRAL_EMBED_ENABLED = True
INSTALLED_APPS += ['central']
CENTRAL_ORIGIN = SERVER_MANIFEST['origins']['central']
CENTRAL_ISSUER = CENTRAL_ORIGIN
ALLOWED_HOSTS = [CENTRAL_ORIGIN.removeprefix('https://'), 'central']
CSRF_TRUSTED_ORIGINS = [CENTRAL_ORIGIN]
SECURE_PROXY_SSL_HEADER = None
SESSION_COOKIE_NAME = '__Host-basework_' + SERVER_MANIFEST['deployment'] + '_session'
CSRF_COOKIE_NAME = '__Host-basework_' + SERVER_MANIFEST['deployment'] + '_csrf'
SECURITY_TRUST_COOKIE = SESSION_COOKIE_NAME + '_trusted'
CENTRAL_BROWSER_COOKIE = '__Host-basework_' + SERVER_MANIFEST['deployment'] + '_browser'
SESSION_COOKIE_SAMESITE = 'Strict'
SESSION_COOKIE_SECURE = True
CSRF_COOKIE_SECURE = True
LANGUAGE_CODE = 'ru-ru'
TIME_ZONE = 'Europe/Moscow'
DATA_UPLOAD_MAX_MEMORY_SIZE = 65536
FRONTEND_DIST = Path('/workspace/frontend-release')
