"""Аккаунт в восстановлении не считается заменой действующего главного."""
from django.db import migrations


SQL = """
CREATE OR REPLACE FUNCTION public.central_remaining_admin() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM basework_administrator b JOIN ownership_user u ON u.id=b.user_id
    JOIN account_security_accountsecurity st ON st.user_id=u.id
    WHERE b.revoked_at IS NULL AND u.is_active AND u.archived_at IS NULL AND u.password NOT LIKE '!%'
      AND NOT st.recovery_required
      AND EXISTS(SELECT 1 FROM account_security_authenticator a WHERE a.user_id=u.id AND a.confirmed AND a.revoked_at IS NULL)
      AND (central_decision(u.id,'basework','users.manage')->>'allowed')::boolean
      AND (central_decision(u.id,'basework','permissions.assign')->>'allowed')::boolean
      AND (central_decision(u.id,'basework','application_admins.manage')->>'allowed')::boolean) THEN
    RAISE EXCEPTION 'central_last_administrator' USING ERRCODE='23514';
  END IF;
END $$;
"""


class Migration(migrations.Migration):
    dependencies=[('central','0005_manifest_variable')]
    operations=[migrations.RunSQL(SQL)]
