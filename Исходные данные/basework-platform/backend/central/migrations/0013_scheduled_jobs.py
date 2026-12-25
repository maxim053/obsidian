"""Отдельный недельный допуск интеграций без продления пользовательской сессии."""
from pathlib import Path
from django.db import migrations


def install(apps, editor):
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')
    editor.execute((Path(__file__).resolve().parents[1] / 'scheduled_jobs_v1.sql').read_text(encoding='utf-8'), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0012_ambassador_jobs')]
    operations = [migrations.RunPython(install)]
