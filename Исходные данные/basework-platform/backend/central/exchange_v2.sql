CREATE OR REPLACE FUNCTION public.central_launch(p jsonb, code_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c jsonb := mw_isolation.claims(); who uuid; sid uuid; a central_application;
BEGIN
  IF c IS NULL OR c->>'kind' IS DISTINCT FROM 'control' THEN RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  sid := (c->>'session')::uuid; who := central_live_session(sid);
  SELECT * INTO a FROM central_application WHERE id=p->>'app';
  IF who IS NULL OR who IS DISTINCT FROM (c->>'user')::uuid OR NOT a.enabled OR jsonb_typeof(p->'contract') IS DISTINCT FROM 'number' OR p->>'contract' IS DISTINCT FROM '1'
    OR a.manifest->>'contract_major'<>'1' OR p->>'origin' IS DISTINCT FROM a.manifest->>'ui_origin'
    OR NOT (central_decision(who,a.id,'open')->>'allowed')::boolean
    OR coalesce(p->>'browser_scope','') !~ '^([a-f0-9]{64})?$'
    OR code_hash !~ '^[a-f0-9]{64}$' OR p->>'challenge' !~ '^[a-f0-9]{64}$'
    OR p->>'channel' !~ '^[a-zA-Z0-9_-]{32,64}$' OR p->>'attempt' !~ '^[a-zA-Z0-9_-]{32,64}$' THEN
    RAISE EXCEPTION 'central_launch_denied' USING ERRCODE='42501'; END IF;
  INSERT INTO central_handoff(id,code_hash,application_id,session_id,origin,attempt,challenge,channel,browser_scope,
      assignment_revision,application_generation,expires_at,used_at)
    VALUES(gen_random_uuid(),code_hash,a.id,sid,p->>'origin',p->>'attempt',p->>'challenge',p->>'channel',coalesce(p->>'browser_scope',''),
      (SELECT assignment_revision FROM central_profile WHERE user_id=who),a.generation,clock_timestamp()+interval '20 seconds',NULL);
END $$;

CREATE OR REPLACE FUNCTION public.central_redeem(p jsonb, code_hash text, token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); h central_handoff; a central_application; who uuid;
  pr central_profile; s account_security_accountsession; credential uuid := (mw_isolation.claims()->>'credential')::uuid;
  expires timestamptz := clock_timestamp()+interval '120 seconds';
BEGIN
  SELECT * INTO h FROM central_handoff q WHERE q.code_hash=central_redeem.code_hash FOR UPDATE;
  SELECT * INTO a FROM central_application WHERE id=app;
  who := central_live_session(h.session_id);
  SELECT * INTO pr FROM central_profile WHERE user_id=who;
  SELECT * INTO s FROM account_security_accountsession WHERE id=h.session_id;
  IF h.id IS NULL OR h.used_at IS NOT NULL OR h.expires_at<=clock_timestamp() OR who IS NULL
    OR h.application_id<>app OR p->>'aud' IS DISTINCT FROM app OR jsonb_typeof(p->'contract') IS DISTINCT FROM 'number' OR p->>'contract' IS DISTINCT FROM '1'
    OR p->>'origin' IS DISTINCT FROM h.origin OR h.origin IS DISTINCT FROM a.manifest->>'ui_origin'
    OR p->>'attempt' IS DISTINCT FROM h.attempt OR p->>'channel' IS DISTINCT FROM h.channel
    OR encode(sha256(convert_to(p->>'verifier','UTF8')),'hex') IS DISTINCT FROM h.challenge
    OR h.assignment_revision<>pr.assignment_revision OR h.application_generation<>a.generation
    OR NOT (central_decision(who,app,'open')->>'allowed')::boolean THEN
    RAISE EXCEPTION 'central_exchange_denied' USING ERRCODE='42501'; END IF;
  UPDATE central_handoff SET used_at=clock_timestamp() WHERE id=h.id;
  INSERT INTO central_applicationsession(id,token_hash,application_id,session_id,credential_id,
    assignment_revision,session_generation,application_generation,created_at,expires_at,revoked_at)
    VALUES(gen_random_uuid(),token_hash,app,s.id,credential,pr.assignment_revision,s.version,a.generation,clock_timestamp(),expires,NULL);
  RETURN jsonb_build_object('sub',who,'name',pr.display_name,'aud',app,'v',1,'credential_id',credential,'browser_scope',h.browser_scope,
    'assignment_revision',pr.assignment_revision,'session_generation',s.version,'expires_at',expires);
END $$;

