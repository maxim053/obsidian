"""Допуск существующих амбассадорских заданий без изменения выданных полномочий."""
from pathlib import Path
from django.db import migrations


def install(apps, editor):
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')
    editor.execute((Path(__file__).resolve().parents[1] / 'jobs_v2.sql').read_text(encoding='utf-8'), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0011_job_grants')]
    operations = [migrations.RunPython(install)]
