"""Негативные проверки границы серверной конфигурации без доступа к БД."""
import copy
import unittest
from .guard import validate as local_validate, ConfigurationError
from .server_guard import validate, DOMAIN


class ServerGuardTests(unittest.TestCase):
    def setUp(self):
        host = 'basework-test.' + DOMAIN
        self.marker = {'deployment': 'stage', 'instance': 'demo2026stage', 'synthetic_only': True,
                       'origins': {'central': 'https://' + host, 'faq': 'https://faq.' + host, 'rooms': 'https://rooms.' + host}}
        self.env = {'BASEWORK_PROFILE': 'basework-server', 'ENVIRONMENT': 'basework_stage', 'PROCESS_MODE': 'web',
                    'DB_HOST': 'postgres', 'DB_PORT': '5432', 'DB_NAME': 'basework_stage', 'DB_USER': 'mw_beta_web',
                    'DB_PASSWORD_FILE': '/run/secrets/db_web_password', 'DJANGO_SECRET_KEY_FILE': '/run/secrets/django_secret_key'}

    def test_valid_runtime(self):
        self.assertEqual(validate(self.env, self.marker)['DB_USER'], 'mw_beta_web')

    def test_wrong_environment_role_database_or_bridge(self):
        for k, v in {'ENVIRONMENT': 'beta', 'DB_NAME': 'mw_beta', 'DB_HOST': 'live-db', 'DB_USER': 'mw_beta_migrator',
                     'DB_PASSWORD_FILE': '/run/secrets/db_migrator_password', 'PROCESS_MODE': 'test',
                     'BASEWORK_FAQ_URL': 'https://legacy.invalid', 'REAL_MESSAGES_ENABLED': 'true',
                     'SOURCE_DATABASE_URL': 'postgres://live', 'BASEWORK_P6_INSTANCE': 'fresh'}.items():
            with self.subTest(key=k), self.assertRaises(ConfigurationError):
                validate({**self.env, k: v}, self.marker)

    def test_mixed_origins_or_data_refused(self):
        for key, val in [('synthetic_only', False), ('instance', '../production'), ('origins', {})]:
            with self.subTest(key=key), self.assertRaises(ConfigurationError):
                validate(self.env, {**self.marker, key: val})

    def test_distinct_migration_credentials(self):
        env = {**self.env, 'PROCESS_MODE': 'migrate', 'DB_USER': 'mw_beta_migrator',
               'DB_PASSWORD_FILE': '/run/secrets/db_migrator_password'}
        self.assertEqual(validate(env, self.marker)['mode'], 'migrate')

    def test_legacy_guard_still_refuses_production(self):
        with self.assertRaises(ConfigurationError):
            local_validate({**self.env, 'ENVIRONMENT': 'production'})

    def test_production_requires_separate_passport_and_database(self):
        m = copy.deepcopy(self.marker)
        m.update(deployment='production', synthetic_only=False)
        m['origins'] = {k: v.replace('basework-test.', 'basework.') for k, v in m['origins'].items()}
        with self.assertRaises(ConfigurationError):
            validate(self.env, m)
        self.assertEqual(validate({**self.env, 'ENVIRONMENT': 'basework_production', 'DB_NAME': 'basework_production'}, m)['environment'], 'basework_production')
