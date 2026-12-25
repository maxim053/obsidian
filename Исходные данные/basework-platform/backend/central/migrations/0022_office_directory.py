"""Серверная SQL-функция справочника пользователей приложения (для встроенного Офиса)."""
from pathlib import Path

from django.db import migrations


def _check_migrator(editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Справочник пользователей требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')


def _directory_sql() -> str:
    return (Path(__file__).resolve().parents[1] / 'directory_v1.sql').read_text(encoding='utf-8')


def install(apps, editor):
    _check_migrator(editor)
    editor.execute(_directory_sql(), params=None)


def uninstall(apps, editor):
    _check_migrator(editor)
    editor.execute('DROP FUNCTION IF EXISTS public.central_directory()', params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0021_session_30_days')]
    operations = [migrations.RunPython(install, uninstall)]
