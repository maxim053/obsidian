"""Серверная привязка браузера для черновиков независимых приложений."""
from pathlib import Path
from django.db import migrations,models


def apply(apps,editor):
    editor.execute((Path(__file__).resolve().parents[1]/'exchange_v2.sql').read_text(encoding='utf-8'),params=None)


class Migration(migrations.Migration):
    dependencies=[('central','0007_strict_protocol_types')]
    operations=[migrations.AddField(model_name='handoff',name='browser_scope',
        field=models.CharField(max_length=64,default='',blank=True)),migrations.RunPython(apply)]
