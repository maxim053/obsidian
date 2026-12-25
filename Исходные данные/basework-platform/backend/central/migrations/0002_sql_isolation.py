"""Новая SQL-граница и контролируемое завершение сессий П1."""
from django.db import migrations
from central.sql_install import install


class Migration(migrations.Migration):
    dependencies = [('central', '0001_initial')]
    operations = [migrations.RunPython(install)]
