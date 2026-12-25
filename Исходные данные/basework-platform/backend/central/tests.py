"""Проверки страниц администрирования и приглашения."""
import json
from types import SimpleNamespace
from unittest.mock import patch

from django.contrib.auth.hashers import check_password
from django.db import DatabaseError
from django.test import RequestFactory, SimpleTestCase, override_settings
from django.utils import timezone

from account_security.services import digest
from accounts.policy import AUTH_PASSWORD_VALIDATORS
from central.views import change, invitation, panel
from ownership.models import User


@override_settings(CENTRAL_EMBED_ENABLED=False)
class AdminGuideTests(SimpleTestCase):
    def setUp(self):
        self.factory = RequestFactory()

    def request(self, authenticated=True):
        request = self.factory.get('/auth/central/', secure=True)
        request.user = SimpleNamespace(is_authenticated=authenticated, pk='synthetic-user')
        request.security_session = SimpleNamespace(level='full') if authenticated else None
        return request

    def render_for(self, main, app_admin=False):
        with patch('central.views.authenticated'), \
             patch('central.services.main_admin', return_value=main), \
             patch('central.services.sql') as sql, \
             patch('central.services.Application.objects.values_list', return_value=['faq']), \
             patch('central.services.AppAdministrator.objects.filter') as app_filter:
            app_filter.return_value.values_list.return_value = ['faq'] if app_admin else []
            response = panel(self.request())
            if main:
                sql.assert_called_once_with('central_actor', 'basework', 'users.manage', False)
            elif app_admin:
                sql.assert_called_once_with('central_actor', 'faq', 'permissions.assign', False)
            return response

    def test_main_admin_receives_guide_and_tab(self):
        response = self.render_for(True)
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, 'id="tab-guide"')
        self.assertContains(response, 'id="pane-guide"')
        self.assertContains(response, 'Заблокировать сотрудника или восстановить вход')
        self.assertContains(response, '9. Переговорки')
        self.assertContains(response, 'Внешняя реклама')
        self.assertContains(response, 'Оператор загрузок')
        self.assertContains(response, 'Для новых встреч используй раздел')
        self.assertContains(response, 'id="new-user-roles"')
        self.assertContains(response, 'id="default-roles"')
        self.assertContains(response, 'id="save-default-roles"')
        self.assertNotContains(response, 'в обоих календарях')
        self.assertIn('no-store', response['Cache-Control'])

    def test_application_admin_does_not_receive_guide(self):
        response = self.render_for(False, app_admin=True)
        self.assertEqual(response.status_code, 200)
        self.assertNotContains(response, 'id="tab-guide"')
        self.assertNotContains(response, 'id="pane-guide"')
        self.assertNotContains(response, 'id="default-roles"')
        self.assertNotContains(response, '9. Переговорки')

    def test_employee_without_administration_is_rejected(self):
        response = self.render_for(False)
        self.assertEqual(response.status_code, 403)
        self.assertNotContains(response, 'id="pane-guide"', status_code=403)

    def test_anonymous_request_is_rejected_before_rendering(self):
        with patch('central.views.services.administration') as administration:
            response = panel(self.request(authenticated=False))
        self.assertEqual(response.status_code, 403)
        self.assertNotContains(response, 'id="pane-guide"', status_code=403)
        administration.assert_not_called()


@override_settings(BASEWORK_ENABLED=True, CENTRAL_ENABLED=True, CENTRAL_EMBED_ENABLED=False,
                   AUTH_PASSWORD_VALIDATORS=AUTH_PASSWORD_VALIDATORS)
class InvitationPasswordTests(SimpleTestCase):
    username = 'employee-fixture'
    code = 'synthetic-invitation'
    password = 'aX7!qP'

    def submit(self, password, *, user, username=None, code=None, invitation_error=None, allow=True):
        request = RequestFactory().post('/auth/basework/access', {
            'username': self.username if username is None else username,
            'code': self.code if code is None else code,
            'new_password1': password, 'new_password2': password,
        }, secure=True)
        request._dont_enforce_csrf_checks = True
        missing = SimpleNamespace(exists=lambda: False)
        with patch('central.views.allow_attempt', return_value=allow) as limiter, \
             patch('central.views.User.objects.filter', return_value=SimpleNamespace(first=lambda: user)), \
             patch('central.models.Profile.objects.filter', return_value=missing), \
             patch('account_security.models.SecurityEvent.objects.filter', return_value=missing), \
             patch('central.views.services.sql', side_effect=invitation_error) as accept:
            response = invitation(request)
        return response, accept, limiter

    def test_six_characters_accepted_even_when_profile_is_not_visible(self):
        response, accept, _ = self.submit(self.password, user=User(username=self.username))
        self.assertContains(response, 'Войдите в BaseWork со своим логином и новым паролем.')
        self.assertContains(response, f'/auth/basework/login?username={self.username}')
        accept.assert_called_once()
        operation, username, code_hash, password_hash = accept.call_args.args
        self.assertEqual((operation, username, code_hash),
                         ('central_accept_invitation', self.username, digest(self.code)))
        self.assertTrue(check_password(self.password, password_hash))

    def test_short_numeric_and_common_passwords_still_rejected(self):
        for password in ('aX7!q', '123456', 'qwerty'):
            with self.subTest(password=password):
                response, accept, limiter = self.submit(password, user=User(username=self.username))
                self.assertEqual(response.status_code, 400)
                accept.assert_not_called()
                limiter.assert_not_called()
                self.assertContains(response, f'value="{self.code}"', status_code=400)

    def test_unknown_login_does_not_fall_back_to_twelve_characters(self):
        response, accept, limiter = self.submit(self.password, user=None)
        self.assertContains(response, 'Код недействителен, использован или истёк.', status_code=400)
        accept.assert_not_called()
        limiter.assert_called_once()

    def test_invalid_code_cannot_set_password(self):
        response, accept, _ = self.submit(self.password, user=User(username=self.username),
                                          invitation_error=DatabaseError())
        self.assertContains(response, 'Код недействителен, использован или истёк.', status_code=400)
        accept.assert_called_once()

    def test_case_insensitive_username_and_paste_cleanup(self):
        canonical = User(username='Sokolova_M.')
        exact_missing = SimpleNamespace(first=lambda: None)
        iexact_found = SimpleNamespace(first=lambda: canonical)
        request = RequestFactory().post('/auth/basework/access', {
            'username': ' sokolova_m.\u200b ',
            'code': f' {self.code}\u200b ',
            'new_password1': self.password,
            'new_password2': self.password,
        }, secure=True)
        request._dont_enforce_csrf_checks = True
        missing = SimpleNamespace(exists=lambda: False)
        with patch('central.views.allow_attempt', return_value=True) as limiter, \
             patch('central.views.User.objects.filter', side_effect=[exact_missing, iexact_found]), \
             patch('central.models.Profile.objects.filter', return_value=missing), \
             patch('account_security.models.SecurityEvent.objects.filter', return_value=missing), \
             patch('central.views.services.sql') as accept:
            response = invitation(request)
        self.assertContains(response, 'Войдите в BaseWork со своим логином и новым паролем.')
        self.assertContains(response, '/auth/basework/login?username=Sokolova_M%2E')
        accept.assert_called_once()
        operation, username, code_hash, _ = accept.call_args.args
        self.assertEqual((operation, username, code_hash),
                         ('central_accept_invitation', 'Sokolova_M.', digest(self.code)))
        self.assertEqual(limiter.call_args.args[2], 'sokolova_m.')

    def test_rate_limit_blocks_code_attempts_with_valid_password(self):
        response, accept, limiter = self.submit(self.password, user=User(username=self.username), allow=False)
        self.assertContains(response, 'Слишком много попыток.', status_code=429)
        limiter.assert_called_once()
        accept.assert_not_called()

    def test_get_prefills_username_and_shows_password_guidance(self):
        request = RequestFactory().get('/auth/basework/access?username=%20Sokolova_M.%0A', secure=True)
        response = invitation(request)
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, 'value="Sokolova_M."')
        self.assertContains(response, 'Не используйте только цифры')


class AdministratorAssignmentTests(SimpleTestCase):
    user_id = '33333333-cccc-3333-3333-333333333333'

    def submit(self, operation='administrator', payload=None, *, target=None, sql_error=None):
        request = RequestFactory().post('/api/v1/central/change', {
            'operation': operation,
            'payload': {'user': self.user_id, 'active': True} if payload is None else payload,
            'revision': 1,
        }, content_type='application/json', secure=True)
        request._dont_enforce_csrf_checks = True
        with patch('central.views.authenticated'), \
             patch('central.services.sql', return_value={'revision': 2}, side_effect=sql_error), \
             patch('central.views.User.objects.only') as users:
            users.return_value.filter.return_value.first.return_value = target
            response = change(request)
        return response.status_code, json.loads(response.content), users

    @staticmethod
    def db_error(message, state='22023'):
        cause = Exception(message)
        cause.sqlstate = state
        error = DatabaseError()
        error.__cause__ = cause
        return error

    def test_assignment_refusal_explains_account_state(self):
        for target, expected in (
            (User(password='!pending'), 'central_administrator_password_required'),
            (User(is_active=False, password='!pending'), 'central_administrator_inactive'),
            (User(archived_at=timezone.now(), password='!pending'), 'central_administrator_archived'),
            (None, 'central_administrator_state_changed'),
            (User(password='установлен'), 'central_administrator_state_changed'),
        ):
            with self.subTest(expected=expected):
                status, data, users = self.submit(target=target, sql_error=self.db_error('central_invalid_user'))
                self.assertEqual((status, data['error']), (400, expected))
                self.assertEqual(set(data), {'error', 'request_id'})
                users.return_value.filter.assert_called_once_with(pk=self.user_id)

    def test_other_operations_and_denials_do_not_read_the_account(self):
        for operation, payload, error, expected in (
            ('user', {'username': 'duplicate', 'name': 'Сотрудник'},
             self.db_error('central_invalid_user'), (400, 'invalid_request')),
            ('administrator', {'user': self.user_id, 'active': False},
             self.db_error('central_invalid_user'), (400, 'invalid_request')),
            ('administrator', None, self.db_error('central_primary_protected', '42501'),
             (403, 'central_primary_protected')),
        ):
            with self.subTest(operation=operation, expected=expected):
                status, data, users = self.submit(operation, payload, sql_error=error)
                self.assertEqual((status, data['error']), expected)
                users.assert_not_called()

    def test_successful_assignment_keeps_the_regular_response(self):
        status, data, users = self.submit()
        self.assertEqual((status, data), (200, {'revision': 2}))
        users.assert_not_called()


class EmbedAndUndoMigrationTests(SimpleTestCase):
    def setUp(self):
        self.factory = RequestFactory()

    def test_legacy_bloggers_routes_redirect_to_external_ads(self):
        from central.embed import page
        for path in ('/apps/bloggers', '/apps/bloggers/overview', '/basework/apps/bloggers'):
            with self.subTest(path=path):
                response = page(self.factory.get(path, secure=True))
                self.assertEqual(response.status_code, 302)
                self.assertEqual(response['Location'], '/apps/external-ads/overview')

    def test_room_svg_serves_light_and_dark_and_rejects_unknown_variant(self):
        from central.embed import room_svg
        for variant in ('light', 'dark'):
            with self.subTest(variant=variant):
                response = room_svg(self.factory.get(f'/rooms-{variant}.svg', secure=True), variant)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response['Content-Type'], 'image/svg+xml')
        other = room_svg(self.factory.get('/rooms-other.svg', secure=True), 'other')
        self.assertEqual(other.status_code, 404)

    def test_migration_0017_blocks_bloggers_undo(self):
        from central.migrations import __dict__ as _unused  # noqa: F401
        import importlib
        mod = importlib.import_module('central.migrations.0017_retire_bloggers_undo')
        sql = mod._central_undo_sql(True)
        self.assertIn('CREATE OR REPLACE FUNCTION public.central_undo(', sql)
        self.assertIn("event.application_id='bloggers'", sql)


class DefaultRolesTests(SimpleTestCase):
    role_a = '11111111-aaaa-1111-1111-111111111111'
    role_b = '22222222-bbbb-2222-2222-222222222222'

    def test_user_and_default_roles_schemas(self):
        from central import services
        with patch('central.services.sql', return_value={'revision': 2}) as sql:
            services.change('user', {'username': 'ivanov', 'name': 'Иванов'}, 1)
            services.change('user', {'username': 'petrov', 'name': 'Петров', 'roles': [self.role_a, self.role_b]}, 1)
            services.change('default_roles', {'roles': [self.role_a]}, 1)
        self.assertEqual(sql.call_count, 3)
        self.assertEqual(sql.call_args_list[0].args[:2], ('central_apply', 'user'))
        self.assertEqual(sql.call_args_list[1].args[2]['roles'], [self.role_a, self.role_b])
        self.assertEqual(sql.call_args_list[2].args[:3], ('central_apply', 'default_roles', {'roles': [self.role_a]}))

    def test_invalid_roles_list_rejected(self):
        from central import services
        for payload in (
            {'roles': 'bad'},
            {'roles': ['not-a-uuid']},
            {'roles': [self.role_a, self.role_a]},
            {'roles': [self.role_a.upper()]},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                services.change('default_roles', payload, 1)

    def test_change_view_maps_default_roles_errors(self):
        request = RequestFactory().post('/api/v1/central/change', {
            'operation': 'default_roles',
            'payload': {'roles': ['not-a-uuid']},
            'revision': 1,
        }, content_type='application/json', secure=True)
        request._dont_enforce_csrf_checks = True
        with patch('central.views.authenticated'):
            response = change(request)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(json.loads(response.content)['error'], 'invalid_request')

        cause = Exception('central_primary_protected')
        cause.sqlstate = '42501'
        db_error = DatabaseError()
        db_error.__cause__ = cause
        request_protected = RequestFactory().post('/api/v1/central/change', {
            'operation': 'default_roles',
            'payload': {'roles': [self.role_a]},
            'revision': 1,
        }, content_type='application/json', secure=True)
        request_protected._dont_enforce_csrf_checks = True
        with patch('central.views.authenticated'), patch('central.services.sql', side_effect=db_error):
            response = change(request_protected)
        self.assertEqual(response.status_code, 403)
        self.assertEqual(json.loads(response.content)['error'], 'central_primary_protected')

    def test_sql_v6_and_migration_0018_preserve_security_contracts(self):
        from pathlib import Path
        central_dir = Path(__file__).resolve().parent
        sql_v6 = (central_dir / 'sql_v6_default_roles.sql').read_text(encoding='utf-8')
        mig_0018 = (central_dir / 'migrations' / '0018_default_roles.py').read_text(encoding='utf-8')
        self.assertIn("WHEN 'default_roles' THEN", sql_v6)
        self.assertIn("FROM central_defaultrole d", sql_v6)
        self.assertIn("event.application_id='bloggers'", sql_v6)
        self.assertIn("RAISE EXCEPTION 'central_invalid_user' USING ERRCODE='22023';", sql_v6)
        self.assertIn("r.application_id = 'faq' AND r.code = 'reader'", mig_0018)
        self.assertIn("r.application_id = 'rooms' AND r.code = 'editor'", mig_0018)
        self.assertIn("central_defaultrole", mig_0018)


class InvitationResilienceTests(SimpleTestCase):
    def test_invitation_ttl_is_24_hours_and_migration_0019_updates_sql(self):
        import importlib
        from central import services
        user_id = '11111111-aaaa-1111-1111-111111111111'
        with patch('central.services.sql', return_value={'invitation': user_id, 'revision': 2}) as sql:
            result = services.change('invitation', {'user': user_id}, 1)
        self.assertEqual(result['expires_in'], 86400)
        self.assertEqual(sql.call_args.args[2]['ttl'], 86400)

        mod = importlib.import_module('central.migrations.0019_invitation_resilience')
        apply_sql = mod._central_apply_sql(86400)
        accept_sql = mod._accept_invitation_sql(True)
        self.assertIn('BETWEEN 1 AND 86400', apply_sql)
        self.assertIn('lower(u.username)=lower(login)', accept_sql)
        self.assertIn('ORDER BY (u.username = login) DESC', accept_sql)


@override_settings(BASEWORK_ENABLED=True, CENTRAL_ENABLED=True, CENTRAL_EMBED_ENABLED=True,
                   CENTRAL_ISSUER='https://testserver', SECURITY_IDLE_SECONDS=3600)
class PresenceTests(SimpleTestCase):
    def setUp(self):
        self.factory = RequestFactory()
        self.tab_id = 'a' * 32

    def authed_request(self, method, path, *, username='admin', is_primary=True, data=None, content_type='application/json'):
        if method == 'GET':
            request = self.factory.get(path, data or {}, secure=True)
        elif content_type == 'application/json':
            body = json.dumps(data if data is not None else {})
            request = self.factory.post(path, body, content_type='application/json', secure=True)
        else:
            request = self.factory.post(path, data or {}, secure=True)
        request.user = SimpleNamespace(is_authenticated=True, pk='00000000-0000-0000-0000-000000000001', username=username)
        request.security_session = SimpleNamespace(pk='00000000-0000-0000-0000-000000000002', level='full')
        request._dont_enforce_csrf_checks = True
        request._is_primary = is_primary
        return request

    def test_panel_renders_presence_tab_only_for_primary_admin_username(self):
        for username, main, primary, expected in (
            ('admin', True, True, True),
            ('admin', True, False, False),
            ('other_admin', True, True, False),
            ('app_admin', False, False, False),
        ):
            with self.subTest(username=username, main=main, primary=primary):
                request = self.authed_request('GET', '/auth/central/', username=username, is_primary=primary)
                with patch('central.views.authenticated'), \
                     patch('central.services.administration', return_value=(main, ['faq'])), \
                     patch('central.services.primary_admin', return_value=primary):
                    response = panel(request)
                self.assertEqual(response.status_code, 200)
                if expected:
                    self.assertContains(response, 'id="tab-presence"')
                    self.assertContains(response, 'id="pane-presence"')
                    self.assertContains(response, 'id="selected-user-presence"')
                else:
                    self.assertNotContains(response, 'id="tab-presence"')
                    self.assertNotContains(response, 'id="pane-presence"')

    def test_presence_overview_restricted_to_primary_admin_username_and_validates_query(self):
        from central.views import presence
        ok_payload = {'server_time': '2026-11-17T03:00:00+03:00', 'target_date': '2026-11-17',
                      'start_date': '2026-11-11', 'days': 7, 'summary': {}, 'users': [], 'visits': []}
        for username, primary, expected_status in (
            ('admin', True, 200),
            ('admin', False, 403),
            ('other_admin', True, 403),
            ('employee', False, 403),
        ):
            with self.subTest(username=username, primary=primary):
                request = self.authed_request('GET', '/api/v1/central/presence?date=2026-11-17&days=7',
                                              username=username, is_primary=primary)
                with patch('central.views.authenticated'), \
                     patch('central.services.primary_admin', return_value=primary), \
                     patch('central.services.sql', return_value=ok_payload) as sql:
                    response = presence(request)
                self.assertEqual(response.status_code, expected_status)
                if expected_status == 200:
                    sql.assert_called_once()
                    self.assertEqual(sql.call_args.args[0], 'central_presence_overview')
                    self.assertEqual(sql.call_args.args[1].isoformat(), '2026-11-17')
                    self.assertEqual(sql.call_args.args[2], 7)
                else:
                    sql.assert_not_called()

        for bad_path in (
            '/api/v1/central/presence?date=bad',
            '/api/v1/central/presence?days=0',
            '/api/v1/central/presence?days=32',
            '/api/v1/central/presence?extra=1',
        ):
            with self.subTest(bad_path=bad_path):
                request = self.authed_request('GET', bad_path, username='admin', is_primary=True)
                with patch('central.views.authenticated'), \
                     patch('central.services.primary_admin', return_value=True), \
                     patch('central.services.sql') as sql:
                    response = presence(request)
                self.assertEqual(response.status_code, 400)
                sql.assert_not_called()

    def test_presence_ping_and_leave_validate_payloads_and_beacon(self):
        from central.views import presence_ping, presence_leave
        valid = {'tab': self.tab_id, 'section': 'app', 'app': 'rooms', 'path': '/overview', 'visible': True, 'activity': False}
        request = self.authed_request('POST', '/api/v1/central/presence/ping', username='employee', is_primary=False, data=valid)
        with patch('central.views.authenticated'), patch('central.services.sql', return_value={'status': 'ok'}) as sql:
            response = presence_ping(request)
        self.assertEqual(response.status_code, 200)
        sql.assert_called_once_with('central_presence_ping', valid)

        for bad in (
            {**valid, 'tab': 'short'},
            {**valid, 'section': 'unknown'},
            {**valid, 'app': '../evil'},
            {**valid, 'visible': 'yes'},
            {**valid, 'extra': 1},
        ):
            with self.subTest(bad=bad):
                req = self.authed_request('POST', '/api/v1/central/presence/ping', data=bad)
                with patch('central.views.authenticated'), patch('central.services.sql') as sql:
                    resp = presence_ping(req)
                self.assertEqual(resp.status_code, 400)
                sql.assert_not_called()

        beacon_req = self.authed_request('POST', '/api/v1/central/presence/leave', data={'tab': self.tab_id}, content_type='form')
        with patch('central.views.authenticated'), patch('central.services.sql', return_value={'status': 'ok'}) as sql:
            beacon_resp = presence_leave(beacon_req)
        self.assertEqual(beacon_resp.status_code, 200)
        sql.assert_called_once_with('central_presence_leave', self.tab_id)

        bad_leave = self.authed_request('POST', '/api/v1/central/presence/leave', data={'tab': 'bad'}, content_type='json')
        with patch('central.views.authenticated'), patch('central.services.sql') as sql:
            self.assertEqual(presence_leave(bad_leave).status_code, 400)
            sql.assert_not_called()

    def test_embed_activity_accepts_empty_and_presence_payloads(self):
        from central.embed import activity
        presence_body = {'tab': self.tab_id, 'section': 'app', 'app': 'loads', 'path': '/overview', 'visible': True}
        fake_queryset = SimpleNamespace(update=lambda **kwargs: 1)
        for body, expected_status in (
            ({}, 200),
            ({'presence': presence_body}, 200),
            ({'user': '00000000-0000-0000-0000-000000000001'}, 400),
            ({'presence': {**presence_body, 'section': 'bad'}}, 400),
        ):
            with self.subTest(body=body):
                req = self.authed_request('POST', '/api/v1/central/activity', data=body)
                with patch('central.embed.authenticated'), \
                     patch('central.embed.AccountSession.objects.filter', return_value=fake_queryset), \
                     patch('central.embed.transaction.atomic'), \
                     patch('central.embed.connection') as mock_conn, \
                     patch('central.services.presence_ping') as ping:
                    mock_conn.vendor = 'postgresql'
                    resp = activity(req)
                self.assertEqual(resp.status_code, expected_status)
                if expected_status == 200 and 'presence' in body:
                    ping.assert_called_once_with({**presence_body, 'activity': True})
                else:
                    ping.assert_not_called()

    def test_session_gate_treats_presence_endpoints_as_background(self):
        from account_security.middleware import SessionGate
        gate = SessionGate(lambda req: SimpleNamespace(status_code=200))
        record = SimpleNamespace(pk='00000000-0000-0000-0000-000000000002', level='full')
        for path in ('/api/v1/central/presence', '/api/v1/central/presence/ping', '/api/v1/central/presence/leave'):
            req = self.factory.post(path, secure=True) if path != '/api/v1/central/presence' else self.factory.get(path, secure=True)
            req.user = SimpleNamespace(is_authenticated=True, pk='00000000-0000-0000-0000-000000000001')
            req.session = SimpleNamespace(session_key='synthetic')
            with patch('account_security.middleware.AccountSession.objects.filter') as filt, \
                 patch('account_security.middleware.state_for', return_value=SimpleNamespace(version=1)), \
                 patch('account_security.middleware.record_valid', return_value=True):
                filt.return_value.first.return_value = record
                resp = gate.check_session(req)
            self.assertEqual(resp.status_code, 200)
            filt.return_value.update.assert_not_called()

    def test_presence_sql_migration_and_health_preserve_rls_and_admin_guard(self):
        from pathlib import Path
        central_dir = Path(__file__).resolve().parent
        sql_text = (central_dir / 'presence_v1.sql').read_text(encoding='utf-8')
        mig_text = (central_dir / 'migrations' / '0020_presence.py').read_text(encoding='utf-8')
        health_text = (central_dir / 'health.py').read_text(encoding='utf-8')
        self.assertIn('REVOKE ALL ON TABLE public.central_presencetab, public.central_presencedaily, public.central_presencevisit FROM PUBLIC, mw_beta_web;', sql_text)
        self.assertIn('FORCE ROW LEVEL SECURITY;', sql_text)
        self.assertIn('basework_no_delete()', sql_text)
        self.assertIn("u.username = 'admin'", sql_text)
        self.assertIn('b.is_primary', sql_text)
        self.assertIn("('central', '0019_invitation_resilience')", mig_text)
        self.assertIn("'0020_presence'", health_text)
        self.assertIn("'central_presencetab', 'central_presencedaily', 'central_presencevisit'", health_text)


class SessionLifetimeTests(SimpleTestCase):
    def test_session_policy_and_migration_0021_use_30_days(self):
        import importlib
        from datetime import timedelta
        from pathlib import Path
        from account_security import policy, services

        self.assertEqual(policy.SESSION_COOKIE_AGE, 30 * 24 * 60 * 60)
        self.assertEqual(policy.SECURITY_IDLE_SECONDS, 30 * 24 * 60 * 60)

        mod = importlib.import_module('central.migrations.0021_session_30_days')
        forward_sql = mod._live_session_sql(thirty_days=True)
        backward_sql = mod._live_session_sql(thirty_days=False)
        self.assertIn("interval '30 days'", forward_sql)
        self.assertIn('a.is_primary', forward_sql)
        self.assertNotIn("interval '1 hour'", forward_sql)
        self.assertNotIn("interval '4 hours'", forward_sql)
        self.assertNotIn("interval '15 minutes'", forward_sql)
        self.assertIn("interval '1 hour'", backward_sql)
        self.assertIn("interval '4 hours'", backward_sql)
        self.assertIn("interval '15 minutes'", backward_sql)

        health_text = (Path(__file__).resolve().parent / 'health.py').read_text(encoding='utf-8')
        self.assertIn("'0021_session_30_days'", health_text)

        base = timezone.now()
        user = SimpleNamespace(pk='u-admin', get_session_auth_hash=lambda: 'cred-hash')
        state = SimpleNamespace(version=1, recovery_required=False)
        record = SimpleNamespace(
            user_id='u-admin',
            revoked_at=None,
            version=1,
            credential_hash='cred-hash',
            created_at=base,
            last_seen=base,
            expires_at=base + timedelta(days=30),
            authenticator_id=1,
            trusted_device_id=None,
            level='full',
        )
        with override_settings(
            CENTRAL_ENABLED=True,
            BASEWORK_ENABLED=False,
            ACCESS_CONTROL_ENABLED=False,
            SECURITY_IDLE_SECONDS=30 * 24 * 60 * 60,
        ), patch('basework.models.Administrator.objects.filter', return_value=SimpleNamespace(exists=lambda: True)), \
           patch('account_security.services.available', return_value=True), \
           patch('account_security.services.Authenticator.objects.filter', return_value=SimpleNamespace(exists=lambda: True)), \
           patch('account_security.services.required', return_value=True), \
           patch('account_security.services.authenticator', return_value=SimpleNamespace(pk=1)):
            self.assertTrue(services.record_valid(record, user, state, now=base + timedelta(hours=5)))
            self.assertTrue(services.record_valid(record, user, state, now=base + timedelta(days=29)))
            self.assertFalse(services.record_valid(record, user, state, now=base + timedelta(days=30)))


@override_settings(BASEWORK_ENABLED=True, CENTRAL_ENABLED=True, CENTRAL_EMBED_ENABLED=True,
                   CENTRAL_ISSUER='https://basework.test')
class OfficeDirectoryTests(SimpleTestCase):
    def test_internal_directory_enforces_service_scope_and_audience(self):
        from contextlib import contextmanager
        from central.views import directory

        @contextmanager
        def fake_scope(_req):
            yield 'office'

        ok_req = RequestFactory().post('/api/v1/central/internal/directory',
                                       json.dumps({'aud': 'office', 'iss': 'https://basework.test', 'contract': 1}),
                                       content_type='application/json', secure=True)
        sql_res = {'v': 1, 'aud': 'office', 'users': [{'id': 'u1', 'username': 'admin', 'name': 'Администратор', 'can_call': True}]}
        with patch('central.views.services.service_scope', side_effect=fake_scope), \
             patch('central.views.services.sql', return_value=sql_res) as sql:
            resp = directory(ok_req)
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(json.loads(resp.content), {**sql_res, 'iss': 'https://basework.test'})
        sql.assert_called_once_with('central_directory')

        for bad_payload in (
            {'aud': 'other', 'iss': 'https://basework.test', 'contract': 1},
            {'aud': 'office', 'iss': 'https://evil.test', 'contract': 1},
        ):
            bad_req = RequestFactory().post('/api/v1/central/internal/directory',
                                            json.dumps(bad_payload),
                                            content_type='application/json', secure=True)
            with patch('central.views.services.service_scope', side_effect=fake_scope), \
                 patch('central.views.services.sql') as sql:
                resp = directory(bad_req)
            self.assertEqual(resp.status_code, 403)
            sql.assert_not_called()

    def test_directory_sql_migration_health_and_manifest_contracts(self):
        import importlib
        from pathlib import Path
        from central.registry import validate

        central_dir = Path(__file__).resolve().parent
        sql_text = (central_dir / 'directory_v1.sql').read_text(encoding='utf-8')
        mig_mod = importlib.import_module('central.migrations.0022_office_directory')
        health_text = (central_dir / 'health.py').read_text(encoding='utf-8')
        install_text = (central_dir / 'sql_install.py').read_text(encoding='utf-8')
        manifest_path = central_dir.parents[1] / 'deploy' / 'manifests' / 'office.json'

        self.assertIn('public.central_service()', sql_text)
        self.assertIn("public.central_decision(u.id, app, 'open')", sql_text)
        self.assertIn('REVOKE ALL ON FUNCTION public.central_directory() FROM PUBLIC;', sql_text)
        self.assertIn('GRANT EXECUTE ON FUNCTION public.central_directory() TO mw_beta_web;', sql_text)
        self.assertEqual(mig_mod.Migration.dependencies, [('central', '0021_session_30_days')])
        self.assertIn('central_directory()', mig_mod._directory_sql())
        self.assertIn("'0022_office_directory'", health_text)
        self.assertIn("has_function_privilege('public.central_directory()','EXECUTE')", health_text)
        self.assertIn("central_directory()", install_text)

        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        validate(manifest)
        self.assertEqual(manifest['id'], 'office')
        self.assertEqual(manifest['ui_origin'], 'https://basework.example.internal')
        self.assertIn('office.call', manifest['actions'])

    def test_embed_page_allows_same_origin_microphone_and_ws_without_office_iframe(self):
        from central.embed import page
        fake_apps = [
            SimpleNamespace(pk='faq', manifest={'ui_origin': 'https://faq.basework.test'}),
        ]
        qs = SimpleNamespace(exclude=lambda **kwargs: fake_apps)
        with patch('central.embed.Application.objects.filter', return_value=qs):
            resp = page(RequestFactory().get('/apps/office/overview', secure=True))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp['Permissions-Policy'], 'camera=(), microphone=(self), geolocation=()')
        self.assertIn("connect-src 'self' wss: ws:", resp['Content-Security-Policy'])
        self.assertIn('frame-src https://faq.basework.test', resp['Content-Security-Policy'])
