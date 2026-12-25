"""Подготовка проверяемого registry v1 оператором; UI активирует только сохранённый digest."""
import hashlib
import json
import re
from urllib.parse import urlsplit
from django.db import transaction
from account_security.operator import require_operator_process
from .models import Application, PreparedManifest, Role

FIELDS = {'id', 'title', 'ui_origin', 'embed_path', 'backend_origin', 'contract_major', 'capabilities',
          'ui_release', 'schema_version', 'theme_version', 'actions', 'resource_types', 'delegable_actions', 'roles'}


def validate(manifest):
    if type(manifest) is not dict or set(manifest)-{'routes'} != FIELDS:
        raise ValueError('Неверные поля манифеста')
    if not re.fullmatch(r'[a-z][a-z0-9-]{1,23}', manifest['id']) or not 1 <= len(manifest['title']) <= 150:
        raise ValueError('Неверное имя приложения')
    if type(manifest['contract_major']) is not int or manifest['contract_major'] != 1:
        raise ValueError('Несовместимый major контракта')
    for key in ('ui_origin', 'backend_origin'):
        value = manifest[key]
        url = urlsplit(value)
        if (url.scheme != 'https' or not url.hostname or url.username or url.password or url.path or url.query
                or url.fragment or '*' in value or url.netloc != url.netloc.lower() or len(value)>255):
            raise ValueError('Требуется точный HTTPS origin')
        if url.port is not None and not 1 <= url.port <= 65535:
            raise ValueError('Неверный порт')
    if manifest['embed_path'] not in {'/p2/', '/embed/'}:
        raise ValueError('Неизвестная точка встраивания')
    if manifest['embed_path'] == '/embed/':
        routes = manifest.get('routes')
        if (type(routes) is not list or not 1<=len(routes)<=32 or len(routes)!=len(set(routes))
            or any(type(route) is not str or not re.fullmatch(r'/(?:[a-z][a-z0-9-]*)(?:/(?:[a-z][a-z0-9-]*|:id)){0,3}',route) for route in routes)
            or '/overview' not in routes or not {'embed.v1','draft.v1'}<=set(manifest['capabilities'])):
            raise ValueError('Неверные маршруты или возможности embed v1')
    elif 'routes' in manifest:
        raise ValueError('Маршруты требуют embed v1')
    for key in ('actions', 'resource_types', 'delegable_actions', 'capabilities'):
        values = manifest[key]
        if type(values) is not list or len(values)>64 or len(values)!=len(set(values)):
            raise ValueError('Неверный список возможностей')
        if any(not isinstance(v,str) or not re.fullmatch(r'[a-z][a-z0-9_.-]{0,63}',v) for v in values):
            raise ValueError('Неверный код возможности')
    if 'open' not in manifest['actions'] or not set(manifest['delegable_actions']) <= set(manifest['actions']):
        raise ValueError('Несогласованные действия')
    if not {'registry.v1','handoff.v1','permissions.v1','identity.v1'} <= set(manifest['capabilities']):
        raise ValueError('Неполный контракт v1')
    for key in ('ui_release', 'schema_version', 'theme_version'):
        if not isinstance(manifest[key],str) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+',manifest[key]):
            raise ValueError('Неверная версия')
    if type(manifest['roles']) is not list or len(manifest['roles'])>32:
        raise ValueError('Неверные роли')
    codes = set()
    for role in manifest['roles']:
        if set(role) != {'code','name','actions','delegable'} or role['code'] in codes or type(role['delegable']) is not bool:
            raise ValueError('Неверная роль')
        codes.add(role['code'])
        if not re.fullmatch(r'[a-z][a-z0-9_]{0,63}',role['code']) or not 1<=len(role['name'])<=150:
            raise ValueError('Неверное имя роли')
        if not set(role['actions'])<=set(manifest['delegable_actions'] if role['delegable'] else manifest['actions']):
            raise ValueError('Роль содержит неизвестное или административное действие')
    return manifest


@transaction.atomic
def prepare(manifest):
    require_operator_process()
    validate(manifest)
    digest = hashlib.sha256(json.dumps(manifest,ensure_ascii=True,sort_keys=True,separators=(',',':')).encode()).hexdigest()
    app, created = Application.objects.get_or_create(pk=manifest['id'],defaults={'manifest':manifest,'enabled':False})
    if created:
        for role in manifest['roles']:
            Role.objects.create(application=app,**role)
    prepared, _ = PreparedManifest.objects.get_or_create(digest=digest,defaults={'application':app,'manifest':manifest})
    return prepared
