"""Продление срока одноразового приглашения до 24 часов и поиск логина без учёта регистра."""
from pathlib import Path

from django.db import migrations


def _replace_once(source: str, old: str, new: str) -> str:
    if source.count(old) != 1:
        raise RuntimeError('Исходная SQL-функция не соответствует миграции')
    return source.replace(old, new, 1)


def _central_apply_sql(ttl_seconds: int) -> str:
    source = (Path(__file__).resolve().parents[1] / 'sql_v6_default_roles.sql').read_text(encoding='utf-8')
    _, marker, rest = source.partition('CREATE OR REPLACE FUNCTION public.central_apply(')
    definition, end, _ = rest.partition('CREATE OR REPLACE FUNCTION public.central_undo(')
    if not marker or not end:
        raise RuntimeError('Не найдено определение функции central_apply')
    sql = 'CREATE OR REPLACE FUNCTION public.central_apply(' + definition
    return _replace_once(
        sql,
        "      OR (p->>'ttl')::integer NOT BETWEEN 1 AND 1800 THEN",
        f"      OR (p->>'ttl')::integer NOT BETWEEN 1 AND {ttl_seconds} THEN",
    )


def _accept_invitation_sql(case_insensitive: bool) -> str:
    source = (Path(__file__).resolve().parents[1] / 'exchange_v1.sql').read_text(encoding='utf-8')
    _, marker, rest = source.partition('CREATE FUNCTION public.central_accept_invitation(')
    if not marker:
        raise RuntimeError('Не найдено определение функции central_accept_invitation')
    sql = 'CREATE OR REPLACE FUNCTION public.central_accept_invitation(' + rest
    if not case_insensitive:
        return sql
    return _replace_once(
        sql,
        '  SELECT u.id INTO who FROM ownership_user u WHERE u.username=login AND u.is_active AND u.archived_at IS NULL FOR UPDATE;',
        '  SELECT u.id INTO who FROM ownership_user u WHERE lower(u.username)=lower(login) AND u.is_active AND u.archived_at IS NULL ORDER BY (u.username = login) DESC, u.id LIMIT 1 FOR UPDATE;',
    )


def _check_migrator(editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Обновление приглашений требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')


def install(apps, editor):
    _check_migrator(editor)
    editor.execute(_central_apply_sql(86400), params=None)
    editor.execute(_accept_invitation_sql(True), params=None)


def uninstall(apps, editor):
    _check_migrator(editor)
    editor.execute(_central_apply_sql(1800), params=None)
    editor.execute(_accept_invitation_sql(False), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0018_default_roles')]
    operations = [migrations.RunPython(install, uninstall)]
