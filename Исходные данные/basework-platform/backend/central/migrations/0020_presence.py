"""Таблицы и защищённые SQL-функции присутствия пользователей (Этап 1)."""
from pathlib import Path
from django.db import migrations


def install(apps, editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Система присутствия требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Миграция требует отдельную роль migrator')
    editor.execute((Path(__file__).resolve().parents[1] / 'presence_v1.sql').read_text(encoding='utf-8'), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0019_invitation_resilience')]
    operations = [migrations.RunPython(install)]
