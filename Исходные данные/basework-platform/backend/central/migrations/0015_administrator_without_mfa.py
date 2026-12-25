"""Обычный администратор может работать без второго фактора."""
from pathlib import Path

from django.db import migrations


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise RuntimeError('Исходная SQL-функция не соответствует миграции')
    return source.replace(old, new, 1)


def install(apps, editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Разграничение администраторов требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')

    directory = Path(__file__).resolve().parents[1]
    original = (directory / 'sql_v1.sql').read_text(encoding='utf-8')
    _, marker, rest = original.partition('CREATE FUNCTION public.central_live_session(')
    definitions, end, _ = rest.partition('CREATE FUNCTION public.central_revoke(')
    if not marker or not end:
        raise RuntimeError('Не найдены исходные функции сессии')
    definitions = 'CREATE OR REPLACE FUNCTION public.central_live_session(' + definitions
    definitions = replace_once(definitions, 'CREATE FUNCTION public.central_actor(',
                               'CREATE OR REPLACE FUNCTION public.central_actor(')
    definitions = replace_once(
        definitions,
        "EXISTS(SELECT 1 FROM basework_administrator a WHERE a.user_id=u.id AND a.revoked_at IS NULL)\n"
        "        OR EXISTS(SELECT 1 FROM account_security_authenticator",
        "EXISTS(SELECT 1 FROM basework_administrator a WHERE a.user_id=u.id AND a.revoked_at IS NULL AND a.is_primary)\n"
        "        OR EXISTS(SELECT 1 FROM account_security_authenticator",
    )
    definitions = replace_once(
        definitions,
        "      AND password_confirmed_at>clock_timestamp()-interval '5 minutes'\n"
        "      AND (app<>'basework' OR factor_confirmed_at>clock_timestamp()-interval '5 minutes'))",
        "      AND (trusted_device_id IS NOT NULL OR (\n"
        "        password_confirmed_at>clock_timestamp()-interval '5 minutes'\n"
        "        AND (app<>'basework' OR (\n"
        "          NOT EXISTS(SELECT 1 FROM basework_administrator b WHERE b.user_id=actor AND b.revoked_at IS NULL AND b.is_primary)\n"
        "          AND NOT EXISTS(SELECT 1 FROM account_security_authenticator a WHERE a.user_id=actor AND a.confirmed AND a.revoked_at IS NULL))\n"
        "          OR factor_confirmed_at>clock_timestamp()-interval '5 minutes'))))",
    )
    editor.execute(definitions, params=None)

    hierarchy = (directory / 'sql_v5_hierarchy.sql').read_text(encoding='utf-8')
    hierarchy = replace_once(
        hierarchy,
        "      IF NOT EXISTS(SELECT 1 FROM ownership_user u JOIN account_security_authenticator a ON a.user_id=u.id\n"
        "        WHERE u.id=target AND u.is_active AND u.archived_at IS NULL AND u.password NOT LIKE '!%'\n"
        "          AND a.confirmed AND a.revoked_at IS NULL) THEN\n"
        "        RAISE EXCEPTION 'central_mfa_enrollment_required' USING ERRCODE='42501'; END IF;",
        "      IF NOT EXISTS(SELECT 1 FROM ownership_user u\n"
        "        WHERE u.id=target AND u.is_active AND u.archived_at IS NULL AND u.password NOT LIKE '!%') THEN\n"
        "        RAISE EXCEPTION 'central_invalid_user' USING ERRCODE='22023'; END IF;",
    )
    editor.execute(hierarchy, params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0014_admin_hierarchy')]
    operations = [migrations.RunPython(install)]
