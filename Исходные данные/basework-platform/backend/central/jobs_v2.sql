CREATE OR REPLACE FUNCTION public.central_job_issue(p jsonb, token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); a central_applicationsession; j central_jobgrant; decision jsonb;
BEGIN
  IF coalesce(p->>'job_id','') !~ '^[a-f0-9]{32}$' OR coalesce(p->>'binding_sha256','') !~ '^[a-f0-9]{64}$'
    OR coalesce(p->>'action','') NOT IN ('integrations.refresh','ambassadors.check','ambassadors.collect') THEN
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
