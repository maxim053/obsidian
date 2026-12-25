-- Недельное полномочие не зависит от браузерной сессии; текущие права проверяются при каждой операции.
CREATE TABLE public.central_scheduledjobgrant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id varchar(24) NOT NULL REFERENCES central_application(id),
  job_id varchar(64) NOT NULL,
  subject_id uuid NOT NULL REFERENCES ownership_user(id),
  credential_id uuid NOT NULL REFERENCES central_servicecredential(id),
  assignment_revision bigint NOT NULL,
  application_generation bigint NOT NULL,
  action varchar(128) NOT NULL CHECK(action='integrations.refresh'),
  binding_sha256 varchar(64) NOT NULL,
  scheduled_for date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  UNIQUE(application_id,job_id),
  UNIQUE(application_id,subject_id,scheduled_for)
);
REVOKE ALL ON TABLE public.central_scheduledjobgrant FROM PUBLIC, mw_beta_web;
ALTER TABLE public.central_scheduledjobgrant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.central_scheduledjobgrant FORCE ROW LEVEL SECURITY;
CREATE POLICY central_scheduled_job_operator ON public.central_scheduledjobgrant
  TO mw_beta_migrator USING(true) WITH CHECK(true);
CREATE TRIGGER central_scheduled_job_immutable BEFORE UPDATE OR DELETE ON public.central_scheduledjobgrant
  FOR EACH ROW EXECUTE FUNCTION public.basework_no_delete();

CREATE FUNCTION public.central_scheduled_job_authorize(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); j central_scheduledjobgrant; decision jsonb;
BEGIN
  SELECT * INTO j FROM central_scheduledjobgrant WHERE application_id=app AND job_id=p->>'job_id';
  IF app IS DISTINCT FROM 'bloggers' OR j.id IS NULL
    OR p->>'sub' IS DISTINCT FROM j.subject_id::text OR p->>'aud' IS DISTINCT FROM app
    OR p->>'contract' IS DISTINCT FROM '1' OR jsonb_typeof(p->'contract') IS DISTINCT FROM 'number'
    OR j.binding_sha256 IS DISTINCT FROM p->>'binding_sha256' OR j.action IS DISTINCT FROM p->>'action'
    OR j.scheduled_for::text IS DISTINCT FROM p->>'scheduled_for' OR j.expires_at<=clock_timestamp()
    OR j.credential_id IS DISTINCT FROM (mw_isolation.claims()->>'credential')::uuid
    OR NOT EXISTS(SELECT 1 FROM central_profile WHERE user_id=j.subject_id AND assignment_revision=j.assignment_revision)
    OR NOT EXISTS(SELECT 1 FROM central_application WHERE id=app AND generation=j.application_generation)
    OR NOT EXISTS(SELECT 1 FROM ownership_user WHERE id=j.subject_id AND is_active AND archived_at IS NULL AND password NOT LIKE '!%') THEN
    RAISE EXCEPTION 'central_scheduled_job_denied' USING ERRCODE='42501';
  END IF;
  decision := central_decision(j.subject_id,app,j.action);
  RETURN decision || jsonb_build_object('v',1,'aud',app,'job_id',j.job_id,'grant_id',j.id,
    'binding_sha256',j.binding_sha256,'scheduled_for',j.scheduled_for,'expires_at',j.expires_at);
END $$;

CREATE FUNCTION public.central_scheduled_job_issue(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); j central_scheduledjobgrant; decision jsonb;
  who uuid := (p->>'sub')::uuid; slot date := (p->>'scheduled_for')::date; due timestamptz;
BEGIN
  due := (slot + time '09:00') AT TIME ZONE 'Europe/Moscow';
  IF app IS DISTINCT FROM 'bloggers' OR p->>'aud' IS DISTINCT FROM app
    OR p->>'contract' IS DISTINCT FROM '1' OR jsonb_typeof(p->'contract') IS DISTINCT FROM 'number'
    OR coalesce(p->>'job_id','') !~ '^[a-f0-9]{32}$' OR coalesce(p->>'binding_sha256','') !~ '^[a-f0-9]{64}$'
    OR p->>'action' IS DISTINCT FROM 'integrations.refresh' OR slot IS NULL
    OR extract(isodow FROM slot)<>1 OR clock_timestamp()<due OR clock_timestamp()>=due+interval '24 hours'
    OR NOT EXISTS(SELECT 1 FROM ownership_user WHERE id=who AND is_active AND archived_at IS NULL AND password NOT LIKE '!%') THEN
    RAISE EXCEPTION 'central_scheduled_job_denied' USING ERRCODE='42501';
  END IF;
  decision := central_decision(who,app,'integrations.refresh');
  IF NOT coalesce((decision->>'allowed')::boolean,false) THEN
    RAISE EXCEPTION 'central_scheduled_job_denied' USING ERRCODE='42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(app || ':weekly:' || who::text || ':' || slot::text,0));
  SELECT * INTO j FROM central_scheduledjobgrant WHERE application_id=app AND subject_id=who AND scheduled_for=slot;
  IF j.id IS NULL THEN
    INSERT INTO central_scheduledjobgrant(application_id,job_id,subject_id,credential_id,
      assignment_revision,application_generation,action,binding_sha256,scheduled_for,expires_at)
    VALUES(app,p->>'job_id',who,(mw_isolation.claims()->>'credential')::uuid,
      (SELECT assignment_revision FROM central_profile WHERE user_id=who),
      (SELECT generation FROM central_application WHERE id=app),'integrations.refresh',p->>'binding_sha256',slot,due+interval '24 hours');
  ELSIF j.job_id IS DISTINCT FROM p->>'job_id' THEN
    RAISE EXCEPTION 'central_scheduled_job_denied' USING ERRCODE='42501';
  END IF;
  RETURN central_scheduled_job_authorize(p);
END $$;
REVOKE ALL ON FUNCTION public.central_scheduled_job_issue(jsonb), public.central_scheduled_job_authorize(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.central_scheduled_job_issue(jsonb), public.central_scheduled_job_authorize(jsonb) TO mw_beta_web;
