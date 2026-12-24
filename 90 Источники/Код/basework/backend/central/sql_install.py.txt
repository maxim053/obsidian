"""Версия 1 SQL-контракта П2; установка только новой миграцией."""
from pathlib import Path

TABLES = ('central_revision', 'central_profile', 'central_application', 'central_preparedmanifest',
          'central_role', 'central_group', 'central_groupmember', 'central_assignment', 'central_personalrule',
          'central_appadministrator', 'central_audit', 'central_invitation', 'central_servicecredential',
          'central_handoff', 'central_applicationsession')
PUBLIC_API = ('central_apply(text,jsonb,bigint)', 'central_actor(text,text,boolean)',
              'central_launch(jsonb,text)', 'central_redeem(jsonb,text,text)',
              'central_authorize(jsonb,text)', 'central_accept_invitation(text,text,text)')


def install(apps, editor):
    if editor.connection.vendor != 'postgresql':
        raise RuntimeError('П2 требует настоящий PostgreSQL; эмуляция SQL-защиты запрещена')
    with editor.connection.cursor() as cursor:
        cursor.execute('SELECT current_user')
        if cursor.fetchone() != ('mw_beta_migrator',):
            raise RuntimeError('Миграция требует отдельную роль migrator')
    for table in TABLES:
        editor.execute(f'REVOKE ALL ON TABLE public.{table} FROM PUBLIC')
        editor.execute(f'ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY')
        editor.execute(f'ALTER TABLE public.{table} FORCE ROW LEVEL SECURITY')
        editor.execute(f'CREATE POLICY central_operator ON public.{table} TO mw_beta_migrator USING (true) WITH CHECK (true)')
        editor.execute(f'CREATE POLICY central_signed_read ON public.{table} FOR SELECT TO mw_beta_web USING (mw_isolation.claims() IS NOT NULL)')
        editor.execute(f'CREATE TRIGGER central_no_delete BEFORE DELETE ON public.{table} FOR EACH ROW EXECUTE FUNCTION public.basework_no_delete()')
    for table in ('central_audit', 'central_preparedmanifest'):
        editor.execute(f"CREATE TRIGGER central_immutable BEFORE UPDATE ON public.{table} FOR EACH ROW EXECUTE FUNCTION security_immutable('')")
    for filename in ('sql_v1.sql', 'exchange_v1.sql'):
        editor.execute((Path(__file__).parent / filename).read_text(encoding='utf-8'), params=None)
    editor.execute("""CREATE TRIGGER central_main_lock BEFORE UPDATE OF is_active,archived_at ON ownership_user
      FOR EACH ROW WHEN (OLD.is_active IS DISTINCT FROM NEW.is_active OR OLD.archived_at IS DISTINCT FROM NEW.archived_at)
      EXECUTE FUNCTION central_main_lock()""")
    editor.execute("""CREATE CONSTRAINT TRIGGER central_main_check AFTER UPDATE ON ownership_user
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.is_active IS DISTINCT FROM NEW.is_active OR OLD.archived_at IS DISTINCT FROM NEW.archived_at)
      EXECUTE FUNCTION central_main_check()""")
    editor.execute('CREATE TRIGGER central_main_lock BEFORE UPDATE ON basework_administrator FOR EACH ROW EXECUTE FUNCTION central_main_lock()')
    editor.execute('CREATE CONSTRAINT TRIGGER central_main_check AFTER UPDATE ON basework_administrator DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION central_main_check()')
    editor.execute('INSERT INTO central_revision(id,value) VALUES(1,1)')
    editor.execute('INSERT INTO central_profile(user_id,display_name,assignment_revision) SELECT id,username,1 FROM ownership_user')
    # Перенесённые сессии завершаются, учётные данные и история остаются прежними.
    editor.execute('UPDATE account_security_accountsession SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL')
    editor.execute('UPDATE account_security_trusteddevice SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL')
    editor.execute('UPDATE account_security_exportpermit SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL')
    editor.execute('UPDATE account_security_accountsecurity SET version=version+1')
    with editor.connection.cursor() as cursor:
        cursor.execute("SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname LIKE 'central_%'")
        functions = [row[0] for row in cursor.fetchall()]
    for signature in functions:
        editor.execute(f'REVOKE ALL ON FUNCTION {signature} FROM PUBLIC')


def grant_runtime(cursor):
    for table in TABLES:
        cursor.execute(f'GRANT SELECT ON public.{table} TO mw_beta_web')
    cursor.execute("SELECT to_regclass('public.central_defaultrole') IS NOT NULL")
    if cursor.fetchone() == (True,):
        cursor.execute('GRANT SELECT ON public.central_defaultrole TO mw_beta_web')
    cursor.execute("SELECT to_regprocedure('public.central_presence_ping(jsonb)') IS NOT NULL")
    if cursor.fetchone() == (True,):
        for signature in (
            'central_presence_ping(jsonb)',
            'central_presence_leave(text)',
            'central_presence_overview(date,integer)',
        ):
            cursor.execute(f'GRANT EXECUTE ON FUNCTION public.{signature} TO mw_beta_web')
    cursor.execute("SELECT to_regprocedure('public.central_directory()') IS NOT NULL")
    if cursor.fetchone() == (True,):
        cursor.execute('GRANT EXECUTE ON FUNCTION public.central_directory() TO mw_beta_web')
    for signature in PUBLIC_API:
        cursor.execute(f'GRANT EXECUTE ON FUNCTION public.{signature} TO mw_beta_web')
    # Старый административный путь не может назначать права в обход П2.
    for signature in ('basework_authorize_admin(uuid)', 'basework_set_application(uuid,text,boolean)'):
        cursor.execute(f'REVOKE EXECUTE ON FUNCTION public.{signature} FROM mw_beta_web')

