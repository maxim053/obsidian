"""Настраиваемые роли по умолчанию для новых и действующих сотрудников."""
from pathlib import Path

from django.db import migrations, models
import django.db.models.deletion
import django.utils.timezone


def install(apps, editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('Настройка ролей по умолчанию требует PostgreSQL')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')

    for statement in (
        'REVOKE ALL ON TABLE public.central_defaultrole FROM PUBLIC',
        'ALTER TABLE public.central_defaultrole ENABLE ROW LEVEL SECURITY',
        'ALTER TABLE public.central_defaultrole FORCE ROW LEVEL SECURITY',
        'CREATE POLICY central_operator ON public.central_defaultrole TO mw_beta_migrator USING (true) WITH CHECK (true)',
        'CREATE POLICY central_signed_read ON public.central_defaultrole FOR SELECT TO mw_beta_web USING (mw_isolation.claims() IS NOT NULL)',
        'CREATE TRIGGER central_no_delete BEFORE DELETE ON public.central_defaultrole FOR EACH ROW EXECUTE FUNCTION public.basework_no_delete()',
        'GRANT SELECT ON public.central_defaultrole TO mw_beta_web',
    ):
        editor.execute(statement)

    sql_path = Path(__file__).resolve().parents[1] / 'sql_v6_default_roles.sql'
    editor.execute(sql_path.read_text(encoding='utf-8'), params=None)

    editor.execute("""
    DO $$
    DECLARE
      v_default_roles uuid[];
      v_who uuid;
      v_granted_users uuid[] := ARRAY[]::uuid[];
      v_rev bigint;
    BEGIN
      SELECT array_agg(r.id ORDER BY r.application_id, r.code)
        INTO v_default_roles
        FROM public.central_role r
       WHERE r.active
         AND r.delegable
         AND ((r.application_id = 'faq' AND r.code = 'reader')
           OR (r.application_id = 'rooms' AND r.code = 'editor'));

      IF v_default_roles IS NOT NULL AND array_length(v_default_roles, 1) > 0 THEN
        INSERT INTO public.central_defaultrole(role_id, active, created_at)
        SELECT x, true, clock_timestamp() FROM unnest(v_default_roles) x
        ON CONFLICT (role_id) DO UPDATE SET active = true;

        FOR v_who IN
          SELECT p.user_id
            FROM public.central_profile p
            JOIN public.ownership_user u ON u.id = p.user_id
           WHERE u.is_active AND u.archived_at IS NULL
           ORDER BY p.user_id
        LOOP
          INSERT INTO public.central_assignment(id, role_id, user_id, group_id, scope_type, scope_id, active)
          SELECT gen_random_uuid(), r_id, v_who, NULL, '', '', true
            FROM unnest(v_default_roles) AS r_id
           WHERE NOT EXISTS (
             SELECT 1
               FROM public.central_assignment a
              WHERE a.user_id = v_who
                AND a.role_id = r_id
                AND a.active
                AND a.scope_type = ''
                AND a.scope_id = ''
           );
          IF FOUND THEN
            PERFORM public.central_revoke_access(v_who);
            v_granted_users := array_append(v_granted_users, v_who);
          END IF;
        END LOOP;

        IF array_length(v_granted_users, 1) > 0 THEN
          UPDATE public.central_revision SET value = value + 1 WHERE id = 1 RETURNING value INTO v_rev;
          INSERT INTO public.central_audit(id, revision, actor_id, operation, application_id, details, occurred_at)
          VALUES(
            gen_random_uuid(),
            v_rev,
            NULL,
            'default_roles_backfill',
            CASE WHEN EXISTS(SELECT 1 FROM public.central_application WHERE id = 'basework') THEN 'basework' END,
            jsonb_build_object(
              'roles', to_jsonb(v_default_roles),
              'users', to_jsonb(v_granted_users),
              'granted_users', array_length(v_granted_users, 1)
            ),
            clock_timestamp()
          );
        END IF;
      END IF;
    END $$;
    """, params=None)


class Migration(migrations.Migration):
    dependencies = [('central', '0017_retire_bloggers_undo')]

    operations = [
        migrations.CreateModel(
            name='DefaultRole',
            fields=[
                ('role', models.OneToOneField(
                    on_delete=django.db.models.deletion.PROTECT,
                    primary_key=True,
                    serialize=False,
                    to='central.role',
                )),
                ('active', models.BooleanField(default=True)),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now)),
            ],
        ),
        migrations.RunPython(install),
    ]
