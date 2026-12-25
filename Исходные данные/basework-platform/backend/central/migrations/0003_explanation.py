"""Объяснение прав: собственный UUID или административная область, без публичного обхода."""
from django.db import migrations

SQL = """
CREATE FUNCTION public.central_explain(target uuid, app text, action text, resource_type text, resource_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c jsonb := mw_isolation.claims(); actor uuid;
BEGIN
  IF c IS NULL THEN RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  actor := central_live_session((c->>'session')::uuid);
  IF actor IS NULL OR actor IS DISTINCT FROM (c->>'user')::uuid THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  IF target<>actor THEN
    IF EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=actor AND revoked_at IS NULL) THEN
      PERFORM central_actor('basework','permissions.assign',false);
    ELSE PERFORM central_actor(app,'permissions.assign',false); END IF;
  END IF;
  PERFORM central_scope(app,resource_type,resource_id);
  RETURN central_decision(target,app,action,resource_type,resource_id);
END $$;
REVOKE ALL ON FUNCTION public.central_explain(uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.central_explain(uuid,text,text,text,text) TO mw_beta_web;
"""


class Migration(migrations.Migration):
    dependencies = [('central', '0002_sql_isolation')]
    operations = [migrations.RunSQL(SQL)]
