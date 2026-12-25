"""Границы подключения общей оболочки к серверным страницам аккаунта."""
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from django.template import Context
from django.test import SimpleTestCase, override_settings

from account_security.templatetags.workspace import workspace_assets


class WorkspaceTemplateTests(SimpleTestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        (self.root / 'index.html').write_text('<script type="module" src="/assets/index-test.js"></script><link rel="stylesheet" href="/assets/index-test.css">', encoding='utf-8')
        self.settings_override = override_settings(CENTRAL_EMBED_ENABLED=True, FRONTEND_DIST=self.root)
        self.settings_override.enable()
        self.addCleanup(self.settings_override.disable)

    def context(self, path='/auth/security/', authenticated=True, level='full'):
        return Context({'request': SimpleNamespace(path=path,
            user=SimpleNamespace(pk='synthetic-user', is_authenticated=authenticated),
            security_session=SimpleNamespace(level=level) if level else None)})

    def test_full_session_reuses_built_workspace(self):
        result = workspace_assets(self.context())
        self.assertTrue(result['enabled'])
        self.assertEqual(result['scripts'], ['/assets/index-test.js'])
        self.assertEqual(result['styles'], ['/assets/index-test.css'])
        self.assertEqual(result['user_id'], 'synthetic-user')
        self.assertEqual(result['kind'], 'security')

    def test_admin_and_nested_security_routes_are_distinguished(self):
        for path in ['/auth/central/', '/auth/security/password/', '/auth/security/confirm/', '/auth/mfa/setup/', '/auth/mfa/recovery/']:
            with self.subTest(path=path):
                self.assertEqual(workspace_assets(self.context(path))['kind'], 'admin' if path.startswith('/auth/central/') else 'security')

    def test_login_and_unrelated_routes_remain_standalone(self):
        for path in ['/auth/basework/login', '/auth/basework/access', '/auth/mfa/login/', '/basework/', '/auth/security-other/']:
            with self.subTest(path=path):
                self.assertEqual(workspace_assets(self.context(path)), {})

    def test_anonymous_partial_and_missing_session_have_no_workspace(self):
        for authenticated, level in [(False, 'full'), (True, 'partial'), (True, None)]:
            with self.subTest(authenticated=authenticated, level=level):
                self.assertEqual(workspace_assets(self.context(authenticated=authenticated, level=level)), {})

    def test_external_and_invalid_bundle_paths_are_not_loaded(self):
        (self.root / 'index.html').write_text('<script type="module" src="https://other.invalid/code.js"></script><script type="module" src="/assets/../code.js"></script><link rel="stylesheet" href="//other.invalid/style.css">', encoding='utf-8')
        self.assertEqual(workspace_assets(self.context()), {})

    def test_unbuilt_or_disabled_workspace_keeps_native_forms(self):
        with override_settings(FRONTEND_DIST=self.root / 'missing'):
            self.assertEqual(workspace_assets(self.context()), {})
        with override_settings(CENTRAL_EMBED_ENABLED=False):
            self.assertEqual(workspace_assets(self.context()), {})
        self.assertEqual(workspace_assets(Context()), {})
