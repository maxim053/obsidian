"""Синтетический HTTPS-прогон: права отзываются отдельно от доверия MFA."""
import copy
import hashlib
import hmac
import json
import os
import secrets
import struct
import sys
import time
import uuid
from pathlib import Path
from tools.server_network import HTTPS, Scenario, RUN, MARKER


def prepare():
    import django
    django.setup()
    from django.db import connection, transaction
    from django.contrib.auth.hashers import make_password
    from ownership.models import User
    from central.models import Profile, Assignment, Role
    from account_security.models import Authenticator, RecoveryCode
    from account_security import services
    from tools.server_database import verify
    verify(connection, 'mw_beta_migrator')
    suffix = uuid.uuid4().hex[:8]
    entries = {}
    with transaction.atomic():
        for case in ('assignment', 'group', 'rule', 'app_admin', 'main_admin', 'role', 'block', 'password', 'disable', 'recovery', 'sessions'):
            password = secrets.token_urlsafe(24)
            user = User.objects.create_user('trust-' + suffix + '-' + case, password)
            services.state_for(user)
            Profile.objects.create(user=user, display_name='Синтетическая проверка доверия ' + case)
            factor = Authenticator.objects.create(user=user, name='Синтетический MFA', confirmed=True)
            recovery = secrets.token_urlsafe(24)
            RecoveryCode.objects.create(user=user, verifier=make_password(recovery))
            for app in ('faq', 'rooms'):
                Assignment.objects.create(user=user, role=Role.objects.get(application_id=app, code='reader'))
            entries[case] = {'id': str(user.pk), 'login': user.username, 'password': password,
                             'totp_key': factor.key, 'recovery_code': recovery}
    path = RUN / ('rights-trust-' + suffix + '-fixture.json')
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
        json.dump(entries, f)
    print(path.name)


def password_login(client, entry):
    client.request('/auth/basework/login')
    return client.request('/auth/basework/login', {'base_work_login-current_step': 'auth',
        'auth-username': entry['login'], 'auth-password': entry['password'],
        'csrfmiddlewaretoken': client.csrf()}, form=True)


def remembered_login(entry):
    client = HTTPS()
    password_login(client, entry)
    value = hmac.new(bytes.fromhex(entry['totp_key']), struct.pack('>Q', int(time.time() // 30)), hashlib.sha1).digest()
    offset = value[-1] & 15
    code = str((struct.unpack('>I', value[offset:offset+4])[0] & 0x7fffffff) % 1000000).zfill(6)
    client.request('/auth/basework/login', {'base_work_login-current_step': 'token', 'token-otp_token': code,
        'token-remember': 'on', 'csrfmiddlewaretoken': client.csrf()}, form=True)
    assert client.request('/api/v1/basework/bootstrap')[0] == 200
    return client


def run(filename, mode):
    assert Path(filename).name == filename and filename.startswith('rights-trust-') and filename.endswith('-fixture.json')
    entries = json.loads((RUN / filename).read_text())
    s = Scenario('rights-trust-result')
    root = s.login('main')
    entry, client, cookie = None, None, None
    def activate(case):
        nonlocal entry, client, cookie
        entry = entries[case]
        client = remembered_login(entry)
        cookie = next(copy.copy(x) for x in client.cookies if x.name.endswith('_trusted'))
    previous = []
    def app_read(server, grant, app):
        return server.request('/api/faq/read' if app == 'faq' else '/api/booking/read', {}, token=grant['token'])[0]
    def change(op, body):
        status, result = root.change(op, body)
        s.check(status == 200, 'Принято изменение ' + op, http=status)
        return result
    def transition(label, op, body, current_app=True):
        grants = []
        if current_app:
            for app in ('faq', 'rooms'):
                server, grant, _ = s.launch(client, app)
                s.check(app_read(server, grant, app) == 200, label + ': чтение до изменения ' + app)
                grants.append((server, grant, app))
        started = time.time()
        result = change(op, body)
        committed = time.time()
        s.check(client.request('/api/v1/basework/bootstrap')[0] in (401, 403), label + ': старая сессия отозвана')
        for server, grant, app in grants:
            status = app_read(server, grant, app)
            denied = time.time()
            s.check(status in (401, 403) and denied - committed <= 60, label + ': старый API закрыт ' + app,
                    started=started, committed=committed, first_denied=denied, elapsed_ms=round(1000*(denied-committed), 2))
        previous.extend(grants)
        password_login(client, entry)
        s.check(client.request('/api/v1/basework/bootstrap')[0] == 200, label + ': повторный вход без MFA')
        actual = next(x for x in client.cookies if x.name == cookie.name)
        s.check(actual.value == cookie.value and actual.expires == cookie.expires,
                label + ': то же доверие, срок не продлён')
        return result
    state = root.state()
    editor = next(r['id'] for r in state['roles'] if r['application_id'] == 'faq' and r['code'] == 'editor')
    def assignment(subject, **extra):
        return {'application': 'faq', 'role': editor, 'user': subject, 'group': None,
                'active': True, 'scope_type': '', 'scope_id': '', **extra}
    if mode == 'rights':
        activate('assignment')
        result = transition('Назначение роли', 'assignment', assignment(entry['id']))
        transition('Снятие роли', 'assignment', assignment(entry['id'], id=result['id'], active=False))
        member = entries['group']
        group_name = member['login']
        group = change('group', {'name': group_name, 'members': [member['id']], 'active': True})
        change('assignment', assignment(None, group=group['id']))
        activate('group')
        transition('Исключение из группы', 'group', {'id': group['id'], 'name': group_name, 'members': [], 'active': True})
        activate('rule')
        rule = {'application': 'faq', 'user': entry['id'], 'action': 'open', 'effect': 'deny',
                'scope_type': '', 'scope_id': '', 'active': True}
        denied_rule = transition('Личный запрет', 'rule', rule)
        status, _ = client.post('/api/v1/central/launch', {'app': 'faq', 'origin': MARKER['origins']['faq'],
            'attempt': 'a'*43, 'challenge': 'a'*64, 'channel': 'b'*32, 'contract': 1})
        s.check(status == 403, 'Доверенное устройство не обходит личный запрет FAQ')
        transition('Снятие запрета', 'rule', {**rule, 'id': denied_rule['id'], 'active': False}, current_app=False)
        for case in ('app_admin', 'main_admin'):
            activate(case)
            for active in (True, False):
                transition(case + ' ' + str(active), case, {'user': entry['id'], 'active': active,
                    **({'application': 'faq'} if case == 'app_admin' else {})})
        member = entries['role']
        custom = {'application': 'faq', 'code': 'trust_' + uuid.uuid4().hex[:8], 'name': 'Проверка роли',
                  'actions': ['open', 'read'], 'active': True}
        role = change('role', custom)
        change('assignment', assignment(member['id'], role=role['id']))
        activate('role')
        transition('Изменение состава роли', 'role', {**custom, 'id': role['id'], 'actions': ['open', 'read', 'edit']})
        s.check(all(app_read(server, grant, app) in (401, 403) for server, grant, app in previous),
                'Ни один старый допуск не ожил после возврата прав')
        for case in ('assignment', 'group', 'rule', 'app_admin', 'main_admin', 'role'):
            change('block', {'user': entries[case]['id'], 'active': False})
        print('EVIDENCE=' + str(s.path))
        return
    assert mode == 'security'
    for case in ('block', 'password', 'disable', 'recovery', 'sessions'):
        target = entries[case]
        other = remembered_login(target)
        saved = next(copy.copy(x) for x in other.cookies if x.name.endswith('_trusted'))
        server, grant, _ = s.launch(other, 'faq')
        if case == 'block':
            change('block', {'user': target['id'], 'active': False})
            change('block', {'user': target['id'], 'active': True})
        elif case == 'password':
            new_password = secrets.token_urlsafe(24)
            status, _ = other.request('/auth/security/password/', {'old_password': target['password'],
                'new_password1': new_password, 'new_password2': new_password, 'csrfmiddlewaretoken': other.csrf()}, form=True)
            s.check(status == 200, 'Синтетический пароль изменён')
            target['password'] = new_password
        elif case == 'disable':
            status, _ = other.request('/auth/security/disable/', {}, form=True, headers={'X-CSRFToken': other.csrf()})
            s.check(status == 200, 'Добровольная MFA отключена штатно')
        elif case == 'recovery':
            status, _ = other.request('/auth/mfa/recovery/', {'username': target['login'], 'password': target['password'],
                'code': target['recovery_code'], 'csrfmiddlewaretoken': other.csrf()}, form=True)
            s.check(status == 200, 'Восстановление синтетического аккаунта выполнено')
        else:
            status, _ = other.request('/api/v1/basework/logout-all', empty=True, headers={'X-CSRFToken': other.csrf()})
            s.check(status == 200, 'Выход из всех сессий выполнен')
        s.check(app_read(server, grant, 'faq') in (401, 403), case + ': старый допуск закрыт')
        other.cookies.set_cookie(saved)
        password_login(other, target)
        if case != 'disable':
            s.check(other.request('/api/v1/basework/bootstrap')[0] in (401, 403), case + ': старое доверие не даёт вход')
        change('block', {'user': target['id'], 'active': False})
    print('EVIDENCE=' + str(s.path))


if __name__ == '__main__':
    assert MARKER['deployment'] == 'stage'
    if sys.argv[1:] == ['prepare']:
        prepare()
    else:
        run(sys.argv[1], sys.argv[2])
