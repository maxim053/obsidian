CREATE TABLE public.central_jobgrant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id varchar(24) NOT NULL REFERENCES central_application(id),
  job_id varchar(64) NOT NULL,
  subject_id uuid NOT NULL REFERENCES ownership_user(id),
  session_id uuid NOT NULL REFERENCES account_security_accountsession(id),
  credential_id uuid NOT NULL REFERENCES central_servicecredential(id),
  assignment_revision bigint NOT NULL,
  session_generation bigint NOT NULL,
  application_generation bigint NOT NULL,
  action varchar(128) NOT NULL,
  binding_sha256 varchar(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  UNIQUE(application_id,job_id)
);
REVOKE ALL ON TABLE public.central_jobgrant FROM PUBLIC, mw_beta_web;
ALTER TABLE public.central_jobgrant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.central_jobgrant FORCE ROW LEVEL SECURITY;
CREATE POLICY central_job_operator ON public.central_jobgrant TO mw_beta_migrator USING(true) WITH CHECK(true);
CREATE TRIGGER central_job_immutable BEFORE UPDATE OR DELETE ON public.central_jobgrant
  FOR EACH ROW EXECUTE FUNCTION public.basework_no_delete();

CREATE FUNCTION public.central_job_authorize(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); j central_jobgrant; who uuid; decision jsonb;
BEGIN
  SELECT * INTO j FROM central_jobgrant WHERE application_id=app AND job_id=p->>'job_id';
  who := central_live_session(j.session_id);
  IF j.id IS NULL OR who IS NULL OR who IS DISTINCT FROM j.subject_id OR p->>'sub' IS DISTINCT FROM who::text
    OR p->>'aud' IS DISTINCT FROM app OR p->>'contract' IS DISTINCT FROM '1'
    OR jsonb_typeof(p->'contract') IS DISTINCT FROM 'number'
    OR j.binding_sha256 IS DISTINCT FROM p->>'binding_sha256' OR j.action IS DISTINCT FROM p->>'action'
    OR j.expires_at<=clock_timestamp()
    OR j.credential_id IS DISTINCT FROM (mw_isolation.claims()->>'credential')::uuid
    OR NOT EXISTS(SELECT 1 FROM central_profile WHERE user_id=who AND assignment_revision=j.assignment_revision)
    OR NOT EXISTS(SELECT 1 FROM central_application WHERE id=app AND generation=j.application_generation)
    OR NOT EXISTS(SELECT 1 FROM account_security_accountsession WHERE id=j.session_id AND version=j.session_generation)
    OR NOT (central_decision(who,app,'open')->>'allowed')::boolean THEN
    RAISE EXCEPTION 'central_job_denied' USING ERRCODE='42501';
  END IF;
  decision := central_decision(who,app,j.action);
  RETURN decision || jsonb_build_object('v',1,'aud',app,'job_id',j.job_id,'grant_id',j.id,
    'binding_sha256',j.binding_sha256,'session_generation',j.session_generation,'expires_at',j.expires_at);
END $$;

CREATE FUNCTION public.central_job_issue(p jsonb, token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); a central_applicationsession; j central_jobgrant; decision jsonb;
BEGIN
  IF coalesce(p->>'job_id','') !~ '^[a-f0-9]{32}$' OR coalesce(p->>'binding_sha256','') !~ '^[a-f0-9]{64}$'
    OR p->>'action' IS DISTINCT FROM 'integrations.refresh' THEN
    RAISE EXCEPTION 'central_job_invalid' USING ERRCODE='22023';
  END IF;
  decision := central_authorize(p || '{"resource_type":"","resource_id":""}'::jsonb,token_hash);
  IF NOT (decision->>'allowed')::boolean THEN RAISE EXCEPTION 'central_job_denied' USING ERRCODE='42501'; END IF;
  SELECT * INTO a FROM central_applicationsession q WHERE q.token_hash=central_job_issue.token_hash AND q.application_id=app;
  IF a.credential_id IS DISTINCT FROM (mw_isolation.claims()->>'credential')::uuid THEN
    RAISE EXCEPTION 'central_job_denied' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(app || ':' || (p->>'job_id'),0));
  SELECT * INTO j FROM central_jobgrant WHERE application_id=app AND job_id=p->>'job_id';
  IF j.id IS NULL THEN
    INSERT INTO central_jobgrant(application_id,job_id,subject_id,session_id,credential_id,
      assignment_revision,session_generation,application_generation,action,binding_sha256,expires_at)
    VALUES(app,p->>'job_id',(p->>'sub')::uuid,a.session_id,a.credential_id,a.assignment_revision,
      a.session_generation,a.application_generation,p->>'action',p->>'binding_sha256',
      least(clock_timestamp()+interval '24 hours',(SELECT expires_at FROM account_security_accountsession WHERE id=a.session_id)));
  ELSIF j.session_id IS DISTINCT FROM a.session_id OR j.assignment_revision IS DISTINCT FROM a.assignment_revision THEN
    RAISE EXCEPTION 'central_job_denied' USING ERRCODE='42501';
  END IF;
  RETURN central_job_authorize(p);
END $$;
REVOKE ALL ON FUNCTION public.central_job_issue(jsonb,text), public.central_job_authorize(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.central_job_issue(jsonb,text), public.central_job_authorize(jsonb) TO mw_beta_web;
