CREATE FUNCTION public.central_service() RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c jsonb := mw_isolation.claims(); app text;
BEGIN
  IF c IS NULL OR c->>'kind' IS DISTINCT FROM 'control' THEN RAISE EXCEPTION 'central_service_denied' USING ERRCODE='42501'; END IF;
  SELECT k.application_id INTO app FROM central_servicecredential k JOIN central_application a ON a.id=k.application_id
    WHERE k.id=(c->>'credential')::uuid AND k.application_id=c->>'application'
      AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>clock_timestamp())
      AND a.enabled AND a.manifest->>'contract_major'='1';
  IF app IS NULL THEN RAISE EXCEPTION 'central_service_denied' USING ERRCODE='42501'; END IF;
  RETURN app;
END $$;

CREATE FUNCTION public.central_launch(p jsonb, code_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c jsonb := mw_isolation.claims(); who uuid; sid uuid; a central_application;
BEGIN
  IF c IS NULL OR c->>'kind' IS DISTINCT FROM 'control' THEN RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  sid := (c->>'session')::uuid; who := central_live_session(sid);
  SELECT * INTO a FROM central_application WHERE id=p->>'app';
  IF who IS NULL OR who IS DISTINCT FROM (c->>'user')::uuid OR NOT a.enabled OR p->>'contract'<>'1'
    OR a.manifest->>'contract_major'<>'1' OR p->>'origin' IS DISTINCT FROM a.manifest->>'ui_origin'
    OR NOT (central_decision(who,a.id,'open')->>'allowed')::boolean
    OR code_hash !~ '^[a-f0-9]{64}$' OR p->>'challenge' !~ '^[a-f0-9]{64}$'
    OR p->>'channel' !~ '^[a-zA-Z0-9_-]{32,64}$' OR p->>'attempt' !~ '^[a-zA-Z0-9_-]{32,64}$' THEN
    RAISE EXCEPTION 'central_launch_denied' USING ERRCODE='42501'; END IF;
  INSERT INTO central_handoff(id,code_hash,application_id,session_id,origin,attempt,challenge,channel,
      assignment_revision,application_generation,expires_at,used_at)
    VALUES(gen_random_uuid(),code_hash,a.id,sid,p->>'origin',p->>'attempt',p->>'challenge',p->>'channel',
      (SELECT assignment_revision FROM central_profile WHERE user_id=who),a.generation,clock_timestamp()+interval '20 seconds',NULL);
END $$;

CREATE FUNCTION public.central_redeem(p jsonb, code_hash text, token_hash text) RETURNS jsonb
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
    OR h.application_id<>app OR p->>'aud' IS DISTINCT FROM app OR p->>'contract'<>'1'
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
  RETURN jsonb_build_object('sub',who,'name',pr.display_name,'aud',app,'v',1,'credential_id',credential,
    'assignment_revision',pr.assignment_revision,'session_generation',s.version,'expires_at',expires);
END $$;

CREATE FUNCTION public.central_authorize(p jsonb, token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); g central_applicationsession; who uuid; result jsonb;
BEGIN
  SELECT * INTO g FROM central_applicationsession q WHERE q.token_hash=central_authorize.token_hash AND q.application_id=app;
  who := central_live_session(g.session_id);
  IF g.id IS NULL OR who IS NULL OR g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp()
    OR p->>'aud' IS DISTINCT FROM app OR p->>'contract'<>'1' OR p->>'sub' IS DISTINCT FROM who::text
    OR (p->>'assignment_revision')::bigint IS DISTINCT FROM g.assignment_revision
    OR (p->>'session_generation')::bigint IS DISTINCT FROM g.session_generation
    OR NOT EXISTS(SELECT 1 FROM central_profile WHERE user_id=who AND assignment_revision=g.assignment_revision)
    OR NOT EXISTS(SELECT 1 FROM central_application WHERE id=app AND generation=g.application_generation)
    OR NOT EXISTS(SELECT 1 FROM central_servicecredential k WHERE k.id=g.credential_id
      AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>clock_timestamp())) THEN
    RAISE EXCEPTION 'central_session_invalid' USING ERRCODE='42501'; END IF;
  PERFORM central_scope(app,coalesce(p->>'resource_type',''),coalesce(p->>'resource_id',''));
  result := central_decision(who,app,p->>'action',coalesce(p->>'resource_type',''),coalesce(p->>'resource_id',''));
  RETURN result || jsonb_build_object('session_generation',g.session_generation,'aud',app,'v',1);
END $$;

CREATE FUNCTION public.central_accept_invitation(login text, code_hash text, password_hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE inv central_invitation; who uuid; rev bigint;
BEGIN
  IF mw_isolation.claims() IS NULL OR password_hash NOT LIKE 'pbkdf2_sha256$%' THEN
    RAISE EXCEPTION 'central_invitation_denied' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(71421411);
  SELECT value INTO rev FROM central_revision WHERE id=1 FOR UPDATE;
  SELECT u.id INTO who FROM ownership_user u WHERE u.username=login AND u.is_active AND u.archived_at IS NULL FOR UPDATE;
  SELECT * INTO inv FROM central_invitation i WHERE i.user_id=who AND i.code_hash=central_accept_invitation.code_hash
    AND i.revoked_at IS NULL AND i.used_at IS NULL AND i.expires_at>clock_timestamp() FOR UPDATE;
  IF who IS NULL OR inv.id IS NULL THEN RAISE EXCEPTION 'central_invitation_denied' USING ERRCODE='42501'; END IF;
  UPDATE central_invitation SET used_at=clock_timestamp() WHERE id=inv.id;
  UPDATE ownership_user SET password=password_hash WHERE id=who;
  PERFORM central_revoke(who);
  UPDATE central_revision SET value=value+1 WHERE id=1 RETURNING value INTO rev;
  INSERT INTO central_audit(id,revision,actor_id,operation,application_id,details,occurred_at)
    VALUES(gen_random_uuid(),rev,who,'invitation_accepted','basework',jsonb_build_object('user',who),clock_timestamp());
  RETURN who;
END $$;
