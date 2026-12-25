from pathlib import Path
from django.db import migrations


def apply(apps, editor):
    editor.execute((Path(__file__).resolve().parents[1]/'sql_v2.sql').read_text(encoding='utf-8'),params=None)


class Migration(migrations.Migration):
    dependencies=[('central','0003_explanation')]
    operations=[migrations.RunPython(apply)]
