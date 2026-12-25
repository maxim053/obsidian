from pathlib import Path
from django.db import migrations


def install(apps, editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Разграничение администраторов требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')
    directory = Path(__file__).resolve().parents[1]
    for filename in ('sql_v5_support.sql', 'sql_v5_hierarchy.sql', 'sql_v5_undo.sql'):
        editor.execute((directory / filename).read_text(encoding='utf-8'), params=None)


class Migration(migrations.Migration):
    dependencies = [
        ('basework', '0006_administrator_tier'),
        ('central', '0013_scheduled_jobs'),
    ]

    operations = [migrations.RunPython(install)]
