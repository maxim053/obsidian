"""Действующее доверие устройства подтверждает административные операции."""
from pathlib import Path
from django.db import migrations


OLD = """      AND password_confirmed_at>clock_timestamp()-interval '5 minutes'
      AND (app<>'basework' OR factor_confirmed_at>clock_timestamp()-interval '5 minutes'))"""
NEW = """      AND (trusted_device_id IS NOT NULL OR (
        password_confirmed_at>clock_timestamp()-interval '5 minutes'
        AND (app<>'basework' OR factor_confirmed_at>clock_timestamp()-interval '5 minutes'))))"""


def actor_sql():
    source = (Path(__file__).resolve().parents[1] / 'sql_v1.sql').read_text(encoding='utf-8')
    _, start, rest = source.partition('CREATE FUNCTION public.central_actor(')
    definition, end, _ = rest.partition('CREATE FUNCTION public.central_revoke(')
    if not start or not end or definition.count(OLD) != 1:
        raise RuntimeError('Исходная версия central_actor не соответствует миграции')
    return 'CREATE OR REPLACE FUNCTION public.central_actor(' + definition


def forward(apps, editor):
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')
    # central_live_session выше уже проверяет срок, отзыв, владельца, фактор и версию доверия.
    editor.execute(actor_sql().replace(OLD, NEW), params=None)


def backward(apps, editor):
    editor.execute(actor_sql(), params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0009_rights_preserve_device_trust')]
    operations = [migrations.RunPython(forward, backward)]
