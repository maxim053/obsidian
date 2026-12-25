"""Продление срока жизни сессии и допустимого простоя в PostgreSQL до 30 дней."""
from pathlib import Path

from django.db import migrations


def _replace_once(source: str, old: str, new: str) -> str:
    if source.count(old) != 1:
        raise RuntimeError('Исходная SQL-функция не соответствует миграции')
    return source.replace(old, new, 1)


def _live_session_sql(*, thirty_days: bool) -> str:
    source = (Path(__file__).resolve().parents[1] / 'sql_v1.sql').read_text(encoding='utf-8')
    _, marker, rest = source.partition('CREATE FUNCTION public.central_live_session(')
    definition, end, _ = rest.partition('CREATE FUNCTION public.central_actor(')
    if not marker or not end:
        raise RuntimeError('Не найдено определение функции central_live_session')
    sql = 'CREATE OR REPLACE FUNCTION public.central_live_session(' + definition
    # Сохраняем правило миграции 0015: второй фактор обязателен только для главного администратора.
    sql = _replace_once(
        sql,
        "EXISTS(SELECT 1 FROM basework_administrator a WHERE a.user_id=u.id AND a.revoked_at IS NULL)\n"
        "        OR EXISTS(SELECT 1 FROM account_security_authenticator",
        "EXISTS(SELECT 1 FROM basework_administrator a WHERE a.user_id=u.id AND a.revoked_at IS NULL AND a.is_primary)\n"
        "        OR EXISTS(SELECT 1 FROM account_security_authenticator",
    )
    if not thirty_days:
        return sql
    sql = _replace_once(
        sql,
        "AND s.expires_at>at_time AND s.last_seen>at_time-interval '1 hour'",
        "AND s.expires_at>at_time AND s.last_seen>at_time-interval '30 days'",
    )
    sql = _replace_once(
        sql,
        "OR (s.created_at>at_time-interval '4 hours' AND s.last_seen>at_time-interval '15 minutes'))",
        "OR (s.created_at>at_time-interval '30 days' AND s.last_seen>at_time-interval '30 days'))",
    )
    return sql


def _check_migrator(editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Обновление срока сессии требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')


def install(apps, editor):
    _check_migrator(editor)
    editor.execute(_live_session_sql(thirty_days=True), params=None)


def uninstall(apps, editor):
    _check_migrator(editor)
    editor.execute(_live_session_sql(thirty_days=False), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0020_presence')]
    operations = [migrations.RunPython(install, uninstall)]
