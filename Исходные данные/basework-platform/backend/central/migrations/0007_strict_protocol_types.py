"""Строгие JSON-типы версии v1 и ограниченного окна ротации, без изменения данных."""
from pathlib import Path
from django.db import migrations


def apply(apps, editor):
    editor.execute((Path(__file__).resolve().parents[1]/'sql_v4.sql').read_text(encoding='utf-8'),params=None)


class Migration(migrations.Migration):
    dependencies=[('central','0006_recovering_administrator')]
    operations=[migrations.RunPython(apply)]
