"""Запрет отмены исторических событий выведенного приложения bloggers в центральном журнале."""
from pathlib import Path

from django.db import migrations


def _central_undo_sql(retire_bloggers: bool) -> str:
    source = (Path(__file__).resolve().parents[1] / 'sql_v5_undo.sql').read_text(encoding='utf-8')
    _, marker, rest = source.partition('CREATE FUNCTION public.central_undo(')
    definition, end, _ = rest.partition('REVOKE ALL ON FUNCTION public.central_history_state(')
    if not marker or not end:
        raise RuntimeError('Не найдено определение функции central_undo')
    definition = 'CREATE OR REPLACE FUNCTION public.central_undo(' + definition
    target = "  IF NOT FOUND OR NOT (event.details ? 'before' AND event.details ? 'after') OR"
    if definition.count(target) != 1:
        raise RuntimeError('Не найдена проверка доступности отмены в central_undo')
    if retire_bloggers:
        definition = definition.replace(
            target,
            "  IF NOT FOUND OR event.application_id='bloggers' OR NOT (event.details ? 'before' AND event.details ? 'after') OR",
            1,
        )
    return definition


def _check_migrator(editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Обновление central_undo требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')


def install(apps, editor):
    _check_migrator(editor)
    editor.execute(_central_undo_sql(True), params=None)


def uninstall(apps, editor):
    _check_migrator(editor)
    editor.execute(_central_undo_sql(False), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0016_external_ads')]
    operations = [migrations.RunPython(install, uninstall)]
