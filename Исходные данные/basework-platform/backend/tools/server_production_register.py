"""Перенос существующих назначений в реестр самостоятельных приложений."""
import json
import os
import secrets
from django.db import transaction
from config.server_guard import read_manifest
from tools.server_database import RUN, verify
from tools.server_stage_seed import manifest


def main():
    if read_manifest()['deployment'] != 'production':
        raise RuntimeError('Требуется отдельный рабочий экземпляр')
    import django
    django.setup()
    from django.db import connection
    from central.registry import prepare
    from central.models import Application, Role, Assignment, ServiceCredential
    from basework.models import Administrator, ApplicationAccess
    from account_security import services as security
    verify(connection, 'mw_beta_migrator')
    output = RUN / 'registered-applications.json'
    if output.exists() or Application.objects.exists():
        raise RuntimeError('Реестр уже подготовлен; повтор требует сверки')
    root_actions = ['open', 'users.manage', 'groups.manage', 'applications.register', 'application_admins.manage', 'permissions.assign', 'sessions.revoke']
    manifests = [manifest('basework', 'BaseWork', 0, root_actions,
                  [{'code': 'main_admin', 'name': 'Главный администратор', 'actions': root_actions, 'delegable': False}], [])]
    for app, title, actions, resources in [
            ('faq', 'Справочник', ['open', 'read', 'edit', 'permissions.assign'], ['document']),
            ('rooms', 'Переговорки', ['open', 'read', 'booking.create', 'booking.update_own', 'booking.cancel_own', 'booking.update_any', 'booking.cancel_any', 'permissions.assign'], ['room', 'booking'])]:
        roles = [{'code': 'reader', 'name': 'Читатель', 'actions': ['open', 'read'], 'delegable': True},
                 {'code': 'editor', 'name': 'Редактор' if app == 'faq' else 'Сотрудник',
                  'actions': ['open', 'read', 'edit'] if app == 'faq' else ['open', 'read', 'booking.create', 'booking.update_own', 'booking.cancel_own'], 'delegable': True},
                 {'code': 'application_admin', 'name': 'Администратор приложения', 'actions': actions, 'delegable': False}]
        manifests.append(manifest(app, title, 0, actions, roles, resources))
    result = {'applications': {}, 'mapping': {'faq': 'reader', 'rooms': 'editor'}, 'assignments': {}}
    with transaction.atomic():
        for m in manifests:
            prepared = prepare(m)
            Application.objects.filter(pk=m['id']).update(enabled=True)
            result['applications'][m['id']] = {'digest': prepared.digest}
        for admin in Administrator.objects.filter(revoked_at__isnull=True):
            Assignment.objects.create(user_id=admin.user_id, role=Role.objects.get(application_id='basework', code='main_admin'))
        for app, code in result['mapping'].items():
            identifiers = set(ApplicationAccess.objects.filter(application=app, revoked_at__isnull=True).values_list('user_id', flat=True))
            role = Role.objects.get(application_id=app, code=code)
            for user_id in identifiers:
                Assignment.objects.create(user_id=user_id, role=role)
            result['assignments'][app] = len(identifiers)
            key = secrets.token_urlsafe(32)
            credential = ServiceCredential.objects.create(application_id=app, secret_hash=security.digest(key))
            result['applications'][app].update(credential_id=str(credential.pk), service_key=key)
        with connection.cursor() as c:
            c.execute('SELECT central_remaining_admin()')
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(result, f)
    print(json.dumps({'registered': list(result['applications']), 'assignments': result['assignments'],
                      'mapping': result['mapping'], 'passwords_and_mfa_changed': False}))


if __name__ == '__main__':
    main()
