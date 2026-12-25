"""Неизменяемый допуск задания; предметная очередь остаётся в приложении."""
from pathlib import Path
from django.db import migrations


def install(apps, editor):
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')
    editor.execute((Path(__file__).resolve().parents[1] / 'jobs_v1.sql').read_text(encoding='utf-8'), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0010_trusted_administration')]
    operations = [migrations.RunPython(install)]
