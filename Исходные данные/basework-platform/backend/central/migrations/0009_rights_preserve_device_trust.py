"""Изменение прав отзывает доступы, сохраняя подтверждённое доверие устройству."""
from pathlib import Path
from django.db import migrations


FULL_REVOKE = ('  FOR who IN SELECT DISTINCT x FROM unnest(affected) x WHERE x IS NOT NULL '
               'ORDER BY x LOOP PERFORM central_revoke(who); END LOOP;')
SELECTIVE_REVOKE = """  FOR who IN SELECT DISTINCT x FROM unnest(affected) x WHERE x IS NOT NULL ORDER BY x LOOP
    IF op IN ('assignment','rule','group','role','app_admin','main_admin') THEN
      PERFORM central_revoke_access(who);
    ELSE
      PERFORM central_revoke(who);
    END IF;
  END LOOP;"""

ACCESS_SQL = """
CREATE FUNCTION public.central_revoke_access(who uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE at_time timestamptz := clock_timestamp();
BEGIN
  PERFORM id FROM ownership_user WHERE id=who FOR UPDATE;
  UPDATE central_profile SET assignment_revision=assignment_revision+1 WHERE user_id=who;
  UPDATE account_security_accountsession SET revoked_at=at_time WHERE user_id=who AND revoked_at IS NULL;
  UPDATE account_security_exportpermit SET revoked_at=at_time WHERE user_id=who AND revoked_at IS NULL;
  UPDATE central_applicationsession SET revoked_at=at_time WHERE revoked_at IS NULL
    AND session_id IN (SELECT id FROM account_security_accountsession WHERE user_id=who);
END $$;
REVOKE ALL ON FUNCTION public.central_revoke_access(uuid) FROM PUBLIC;

CREATE FUNCTION public.central_admin_access_revoked() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM central_revoke_access(NEW.user_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.central_admin_access_revoked() FROM PUBLIC;
"""


def application_sql():
    # Используется зафиксированная версия только central_apply: обмен браузера не меняется.
    source = (Path(__file__).resolve().parents[1] / 'sql_v4.sql').read_text(encoding='utf-8')
    apply_sql, separator, _ = source.partition('CREATE OR REPLACE FUNCTION public.central_launch')
    if not separator or apply_sql.count(FULL_REVOKE) != 1:
        raise RuntimeError('Исходная версия central_apply не соответствует миграции')
    return apply_sql


def trigger(editor, function):
    editor.execute('DROP TRIGGER basework_revoke ON basework_administrator')
    editor.execute('CREATE TRIGGER basework_revoke AFTER UPDATE ON basework_administrator '
                   'FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) '
                   f'EXECUTE FUNCTION {function}()')


def forward(apps, editor):
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Требуется отдельная миграционная роль')
    editor.execute(ACCESS_SQL, params=None)
    editor.execute(application_sql().replace(FULL_REVOKE, SELECTIVE_REVOKE), params=None)
    trigger(editor, 'central_admin_access_revoked')


def backward(apps, editor):
    editor.execute(application_sql(), params=None)
    trigger(editor, 'basework_applicationaccess_revoke')
    editor.execute('DROP FUNCTION public.central_admin_access_revoked()')
    editor.execute('DROP FUNCTION public.central_revoke_access(uuid)')


class Migration(migrations.Migration):
    dependencies = [('central', '0008_browser_scope')]
    operations = [migrations.RunPython(forward, backward)]
