"""Переименование приложения bloggers во Внешняя реклама (external-ads) в центральном реестре."""
import hashlib
import json
from pathlib import Path

from django.db import migrations


def install(apps, editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Переименование приложения центра требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')

    directory = Path(__file__).resolve().parents[1]
    original = (directory / 'scheduled_jobs_v1.sql').read_text(encoding='utf-8')
    _, marker, rest = original.partition('CREATE FUNCTION public.central_scheduled_job_authorize(')
    definitions, end, _ = rest.partition('REVOKE ALL ON FUNCTION public.central_scheduled_job_issue(')
    if not marker or not end:
        raise RuntimeError('Не найдены исходные функции плановых заданий')
    definitions = 'CREATE OR REPLACE FUNCTION public.central_scheduled_job_authorize(' + definitions
    definitions = definitions.replace(
        'CREATE FUNCTION public.central_scheduled_job_issue(',
        'CREATE OR REPLACE FUNCTION public.central_scheduled_job_issue(',
        1,
    )
    if definitions.count("IF app IS DISTINCT FROM 'bloggers'") != 2:
        raise RuntimeError('Не совпали условия приложения в функциях плановых заданий')
    definitions = definitions.replace("IF app IS DISTINCT FROM 'bloggers'", "IF app IS DISTINCT FROM 'external-ads'")
    editor.execute(definitions, params=None)

    Application = apps.get_model('central', 'Application')
    PreparedManifest = apps.get_model('central', 'PreparedManifest')
    old = Application.objects.filter(pk='bloggers').first()
    if old is not None:
        manifest = dict(old.manifest) if isinstance(old.manifest, dict) else {}
        manifest['id'] = 'external-ads'
        manifest['title'] = 'Внешняя реклама'
        digest = hashlib.sha256(
            json.dumps(manifest, ensure_ascii=True, sort_keys=True, separators=(',', ':')).encode()
        ).hexdigest()
        target, _ = Application.objects.get_or_create(
            pk='external-ads',
            defaults={
                'manifest': manifest,
                'enabled': old.enabled,
                'registration_revision': old.registration_revision,
                'generation': old.generation,
                'updated_at': old.updated_at,
                'updated_by_id': old.updated_by_id,
            },
        )
        PreparedManifest.objects.get_or_create(
            digest=digest,
            defaults={'application_id': target.pk, 'manifest': manifest},
        )
        editor.execute("""
          UPDATE public.central_application
             SET enabled = false, generation = generation + 1, updated_at = clock_timestamp()
           WHERE id = 'bloggers' AND enabled;
          UPDATE public.central_role
             SET application_id = 'external-ads'
           WHERE application_id = 'bloggers'
             AND NOT EXISTS (
               SELECT 1 FROM public.central_role r2
                WHERE r2.application_id = 'external-ads' AND r2.code = central_role.code
             );
          UPDATE public.central_personalrule
             SET application_id = 'external-ads'
           WHERE application_id = 'bloggers';
          UPDATE public.central_appadministrator
             SET application_id = 'external-ads'
           WHERE application_id = 'bloggers'
             AND NOT EXISTS (
               SELECT 1 FROM public.central_appadministrator a2
                WHERE a2.application_id = 'external-ads' AND a2.user_id = central_appadministrator.user_id
             );
          UPDATE public.central_servicecredential
             SET application_id = 'external-ads'
           WHERE application_id = 'bloggers';
          UPDATE public.central_applicationsession
             SET revoked_at = clock_timestamp()
           WHERE application_id = 'bloggers' AND revoked_at IS NULL;
        """)


class Migration(migrations.Migration):
    dependencies = [('central', '0015_administrator_without_mfa')]
    operations = [migrations.RunPython(install)]
