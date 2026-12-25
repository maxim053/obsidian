"""Готовность П2 включает SQL-границу; успешного SELECT 1 недостаточно."""
from .sql_install import TABLES
from django.conf import settings


def ready(cursor):
    cursor.execute("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")
    if cursor.fetchone()!=('mw_beta_web',False,False):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0007_strict_protocol_types'")
    if cursor.fetchone()!=(1,):return False
    if getattr(settings, 'CENTRAL_EMBED_ENABLED', False):
        cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0008_browser_scope'")
        if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0009_rights_preserve_device_trust'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0010_trusted_administration'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0016_external_ads'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0017_retire_bloggers_undo'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0018_default_roles'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0019_invitation_resilience'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0020_presence'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0021_session_30_days'")
    if cursor.fetchone()!=(1,):return False
    cursor.execute("SELECT count(*) FROM django_migrations WHERE app='central' AND name='0022_office_directory'")
    if cursor.fetchone()!=(1,):return False
    checked_tables = [*TABLES, 'central_defaultrole', 'central_presencetab', 'central_presencedaily', 'central_presencevisit']
    cursor.execute("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
        "WHERE n.nspname='public' AND c.relname=ANY(%s) AND c.relrowsecurity AND c.relforcerowsecurity "
        "AND pg_get_userbyid(c.relowner)<>current_user AND NOT has_table_privilege(c.oid,'INSERT,UPDATE,DELETE')",[checked_tables])
    if cursor.fetchone()!=(len(checked_tables),):return False
    cursor.execute("SELECT has_function_privilege('public.central_apply(text,jsonb,bigint)','EXECUTE'), "
        "has_function_privilege('public.basework_authorize_admin(uuid)','EXECUTE'), "
        "has_function_privilege('public.central_presence_overview(date,integer)','EXECUTE'), "
        "has_function_privilege('public.central_presence_viewer()','EXECUTE'), "
        "has_function_privilege('public.central_directory()','EXECUTE')")
    return cursor.fetchone()==(True,False,True,False,True)
