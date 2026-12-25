"""Серверные операции центрального контура; секреты не включаются в диагностику."""
import hashlib
import json
import re
import secrets
import uuid
from contextlib import contextmanager
from django.conf import settings
from django.core.exceptions import PermissionDenied
from django.db import connection, transaction
from django.db.models import Q
from django.utils import timezone
from django.utils.crypto import constant_time_compare
from django.views.decorators.debug import sensitive_variables
from data_isolation.context import scope
from account_security import services as security
from basework.models import Administrator
from .models import (Application, AppAdministrator, Assignment, Audit, DefaultRole, Group, GroupMember,
                     PersonalRule, PreparedManifest, Profile, Revision, Role, ServiceCredential)


def sql(name, *values):
    signatures = {
        'central_apply': '%s,%s::jsonb,%s', 'central_actor': '%s,%s,%s',
        'central_explain': '%s,%s,%s,%s,%s', 'central_launch': '%s::jsonb,%s',
        'central_redeem': '%s::jsonb,%s,%s', 'central_authorize': '%s::jsonb,%s',
        'central_accept_invitation': '%s,%s,%s',
        'central_job_issue': '%s::jsonb,%s', 'central_job_authorize': '%s::jsonb',
        'central_scheduled_job_issue': '%s::jsonb', 'central_scheduled_job_authorize': '%s::jsonb',
        'central_undo': '%s::uuid,%s',
        'central_presence_ping': '%s::jsonb', 'central_presence_leave': '%s',
        'central_presence_overview': '%s::date,%s',
        'central_directory': '',
    }
    with transaction.atomic(), connection.cursor() as cursor:
        cursor.execute('SELECT public.' + name + '(' + signatures[name] + ')',
                       [json.dumps(v, ensure_ascii=False) if isinstance(v, dict) else v for v in values])
        result = cursor.fetchone()[0]
        return json.loads(result) if isinstance(result, str) and result.startswith('{') else result


def main_admin(user):
    return bool(user.is_authenticated and Administrator.objects.filter(user=user, revoked_at__isnull=True).exists())


def primary_admin(user):
    return bool(user.is_authenticated and Administrator.objects.filter(user=user, revoked_at__isnull=True, is_primary=True).exists())


def can_view_presence(user):
    # На Этапе 1 раздел присутствия открыт только главному администратору с логином admin.
    return bool(user.is_authenticated and getattr(user, 'username', None) == 'admin' and primary_admin(user))


PRESENCE_SECTIONS = frozenset({'desktop', 'app', 'admin', 'security', 'profile', 'notifications', 'other'})


def validate_presence_payload(payload, *, require_activity=True):
    expected = {'tab', 'section', 'app', 'path', 'visible'}
    if require_activity:
        expected.add('activity')
    if type(payload) is not dict or set(payload) != expected:
        raise ValueError('invalid_presence')
    if (type(payload['tab']) is not str or not re.fullmatch(r'[a-f0-9]{32}', payload['tab'])
            or type(payload['section']) is not str or payload['section'] not in PRESENCE_SECTIONS
            or type(payload['app']) is not str or len(payload['app']) > 24
            or not re.fullmatch(r'([a-z][a-z0-9-]{1,23})?', payload['app'])
            or type(payload['path']) is not str or len(payload['path']) > 200
            or type(payload['visible']) is not bool):
        raise ValueError('invalid_presence')
    if require_activity and type(payload['activity']) is not bool:
        raise ValueError('invalid_presence')
    return dict(payload)


def presence_ping(payload):
    return sql('central_presence_ping', payload)


def presence_leave(tab=''):
    return sql('central_presence_leave', tab)


def presence_overview(target_date=None, days=1):
    return sql('central_presence_overview', target_date, days)


def explain(user_id, app, action, resource_type='', resource_id=''):
    return sql('central_explain', str(user_id), app, action, resource_type, resource_id)


def administration(user):
    if main_admin(user):
        sql('central_actor', 'basework', 'users.manage', False)
        return True, [app for app in Application.objects.values_list('pk', flat=True) if app != 'bloggers']
    apps = []
    for app in AppAdministrator.objects.filter(user=user, active=True).values_list('application_id', flat=True):
        try:
            sql('central_actor', app, 'permissions.assign', False)
            apps.append(app)
        except PermissionDenied:
            continue
    if not apps:
        raise PermissionDenied()
    return False, apps


def catalog(user):
    result = []
    for app in Application.objects.exclude(pk='basework').filter(enabled=True):
        decision = explain(user.pk, app.pk, 'open')
        if decision['allowed']:
            result.append({'id': app.pk, 'title': app.manifest['title'], 'access': 'allowed',
                           'availability': 'unavailable', 'contract': app.manifest['contract_major']})
    return result


def audit_page(apps, cursor=None):
    audit_apps = list(set(apps) | ({'bloggers'} if 'external-ads' in apps else set()))
    events = Audit.objects.filter(application_id__in=audit_apps)
    if cursor:
        try:
            revision_text, identifier = cursor.split(':', 1)
            revision = int(revision_text)
            if revision < 1 or str(uuid.UUID(identifier)) != identifier:
                raise ValueError()
        except (AttributeError, TypeError, ValueError):
            raise ValueError('invalid_cursor')
        events = events.filter(Q(revision__lt=revision) | Q(revision=revision, id__lt=identifier))
    rows = list(events.order_by('-revision', '-id').values(
        'id', 'revision', 'operation', 'actor_id', 'application_id', 'details', 'occurred_at')[:51])
    next_cursor = f"{rows[49]['revision']}:{rows[49]['id']}" if len(rows) > 50 else None
    return {'events': rows[:50], 'next': next_cursor}


def admin_state(user):
    main, apps = administration(user)
    profiles = Profile.objects.select_related('user').order_by('display_name')
    users = []
    for p in profiles:
        row = {'id': str(p.pk), 'name': p.display_name, 'username': p.user.username}
        if main:
            tier = Administrator.objects.filter(user_id=p.pk, revoked_at__isnull=True).values_list('is_primary', flat=True).first()
            row.update(active=p.user.is_active, main_admin=tier is True, administrator=tier is False,
                       mfa=security.authenticator(p.user) is not None)
        users.append(row)
    groups = list(Group.objects.order_by('name').values('id', 'name', 'active'))
    if main:
        for group in groups:
            group['members'] = list(GroupMember.objects.filter(group_id=group['id'], active=True).values_list('user_id', flat=True))
    applications = [{'id': a.pk, 'manifest': a.manifest, 'enabled': a.enabled, 'revision': a.registration_revision}
                    for a in Application.objects.filter(pk__in=apps).order_by('pk')]
    history = audit_page(apps)
    result = {'actor_id': str(user.pk), 'main': main, 'primary': primary_admin(user), 'can_view_presence': can_view_presence(user), 'revision': Revision.objects.get(pk=1).value, 'users': users, 'groups': groups,
        'applications': applications, 'roles': list(Role.objects.filter(application_id__in=apps).values()),
        'assignments': list(Assignment.objects.filter(role__application_id__in=apps).values()),
        'rules': list(PersonalRule.objects.filter(application_id__in=apps).values()),
        'audit': history['events'], 'audit_next': history['next']}
    if main:
        result['prepared'] = list(PreparedManifest.objects.filter(application_id__in=apps).values('id', 'application_id', 'digest', 'manifest'))
        result['app_admins'] = list(AppAdministrator.objects.filter(active=True, application_id__in=apps).values('user_id', 'application_id'))
        result['credentials'] = list(ServiceCredential.objects.filter(application_id__in=apps).values('id', 'application_id', 'created_at', 'expires_at', 'revoked_at'))
        result['default_roles'] = [str(role_id) for role_id in DefaultRole.objects.filter(
            active=True, role__active=True, role__delegable=True, role__application_id__in=apps
        ).order_by('role_id').values_list('role_id', flat=True)]
    return result


SCHEMAS = {
    'user': ({'username', 'name'}, {'id', 'roles'}), 'profile': ({'user', 'name'}, set()),
    'block': ({'user', 'active'}, set()), 'sessions': ({'user'}, set()),
    'invitation': ({'user'}, set()), 'group': ({'name', 'members', 'active'}, {'id'}),
    'role': ({'application', 'code', 'name', 'actions', 'active'}, {'id'}),
    'default_roles': ({'roles'}, set()),
    'assignment': ({'application', 'role', 'user', 'group', 'active', 'scope_type', 'scope_id'}, {'id'}),
    'rule': ({'application', 'user', 'action', 'effect', 'active', 'scope_type', 'scope_id'}, {'id'}),
    'main_admin': ({'user', 'active'}, set()), 'administrator': ({'user', 'active'}, set()),
    'app_admin': ({'application', 'user', 'active'}, set()),
    'activate': ({'application', 'prepared', 'digest', 'registration_revision', 'enabled'}, set()),
    'application': ({'application', 'enabled', 'registration_revision'}, set()),
    'credential_rotate': ({'application', 'overlap_seconds'}, set()),
    'credential_revoke': ({'application', 'id'}, set()),
}


INVITATION_TTL = 86400


@sensitive_variables()
def change(operation, payload, revision):
    if operation not in SCHEMAS or type(payload) is not dict or type(revision) is not int or revision < 1:
        raise ValueError('invalid_request')
    required, optional = SCHEMAS[operation]
    if set(payload) - required - optional or required - set(payload):
        raise ValueError('invalid_fields')
    if operation == 'credential_rotate' and (type(payload['overlap_seconds']) is not int
                                             or not 0 <= payload['overlap_seconds'] <= 300):
        raise ValueError('invalid_overlap')
    for field in ('active', 'enabled'):
        if field in payload and type(payload[field]) is not bool:
            raise ValueError('invalid_boolean')
    for field in ('id', 'user', 'group', 'role', 'prepared'):
        if payload.get(field) is not None and str(uuid.UUID(payload[field])) != payload[field]:
            raise ValueError('invalid_uuid')
    for field in ('members', 'actions', 'roles'):
        if field in payload and (not isinstance(payload[field], list) or len(payload[field]) != len(set(payload[field]))):
            raise ValueError('invalid_list')
    if 'roles' in payload and (len(payload['roles']) > 64 or any(
            not isinstance(item, str) or str(uuid.UUID(item)) != item for item in payload['roles'])):
        raise ValueError('invalid_uuid')
    p = dict(payload)
    secret = None
    if operation in {'invitation', 'credential_rotate'}:
        secret = secrets.token_urlsafe(32)
        if operation == 'invitation':
            p.update(code_hash=security.digest(secret), ttl=INVITATION_TTL, unusable_password='!' + secrets.token_urlsafe(32))
        else:
            p.update(id=str(uuid.uuid4()), secret_hash=security.digest(secret))
    result = sql('central_apply', operation, p, revision)
    if secret:
        result['code' if operation == 'invitation' else 'service_key'] = secret
        result['expires_in'] = INVITATION_TTL if operation == 'invitation' else None
    return result


def undo(event_id, revision):
    if type(event_id) is not str or str(uuid.UUID(event_id)) != event_id or type(revision) is not int or revision < 1:
        raise ValueError('invalid_request')
    return sql('central_undo', event_id, revision)


@contextmanager
@sensitive_variables()
def service_scope(request):
    if request.headers.get('Origin') or request.COOKIES:
        raise PermissionDenied()
    app, identifier = request.headers.get('X-Application', ''), request.headers.get('X-Credential', '')
    authorization = request.headers.get('Authorization', '')
    if not authorization.startswith('Bearer ') or len(authorization) != 50:
        raise PermissionDenied()
    try:
        key = ServiceCredential.objects.get(pk=uuid.UUID(identifier), application_id=app, revoked_at__isnull=True)
    except (ValueError, ServiceCredential.DoesNotExist):
        raise PermissionDenied() from None
    if (key.expires_at and key.expires_at <= timezone.now()) or not constant_time_compare(key.secret_hash, security.digest(authorization[7:])):
        raise PermissionDenied()
    marker = scope.set({'kind': 'control', 'application': app, 'credential': str(key.pk)})
    try:
        yield app
    finally:
        scope.reset(marker)
