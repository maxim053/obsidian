CREATE OR REPLACE FUNCTION public.central_apply(op text, p jsonb, expected bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE actor uuid; c jsonb := mw_isolation.claims(); app text; act text; rev bigint; target uuid;
  identifier uuid; v_role uuid; v_group uuid; scope_type text; scope_id text; enabled boolean;
  affected uuid[] := ARRAY[]::uuid[]; who uuid; old jsonb; result jsonb := '{}'::jsonb;
  v_manifest jsonb; allowed_keys text[]; is_main boolean; had_admin boolean; safe_details jsonb;
BEGIN
  IF c IS NULL OR jsonb_typeof(p)<>'object' OR octet_length(p::text)>32768 THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(71421411);
  SELECT value INTO rev FROM central_revision WHERE id=1 FOR UPDATE;
  IF expected IS DISTINCT FROM rev THEN RAISE EXCEPTION 'central_stale_revision' USING ERRCODE='40001'; END IF;
  had_admin := EXISTS(SELECT 1 FROM basework_administrator WHERE revoked_at IS NULL);
  app := coalesce(p->>'application','basework');
  is_main := EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=(c->>'user')::uuid AND revoked_at IS NULL);
  act := CASE op WHEN 'group' THEN 'groups.manage' WHEN 'role' THEN 'permissions.assign'
    WHEN 'assignment' THEN 'permissions.assign' WHEN 'rule' THEN 'permissions.assign'
    WHEN 'main_admin' THEN 'application_admins.manage' WHEN 'app_admin' THEN 'application_admins.manage'
    WHEN 'activate' THEN 'applications.register' WHEN 'application' THEN 'applications.register'
    WHEN 'credential_rotate' THEN 'applications.register' WHEN 'credential_revoke' THEN 'applications.register'
    WHEN 'sessions' THEN 'sessions.revoke' ELSE 'users.manage' END;
  IF is_main THEN actor := central_actor('basework',act);
  ELSE
    IF op NOT IN ('assignment','rule') OR app='basework' THEN
      RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
    actor := central_actor(app,'permissions.assign');
  END IF;
  allowed_keys := CASE op
    WHEN 'user' THEN ARRAY['id','username','name']
    WHEN 'profile' THEN ARRAY['user','name']
    WHEN 'block' THEN ARRAY['user','active']
    WHEN 'invitation' THEN ARRAY['user','code_hash','ttl','unusable_password']
    WHEN 'group' THEN ARRAY['id','name','members','active']
    WHEN 'role' THEN ARRAY['id','application','code','name','actions','active']
    WHEN 'assignment' THEN ARRAY['id','application','role','user','group','scope_type','scope_id','active']
    WHEN 'rule' THEN ARRAY['id','application','user','action','effect','scope_type','scope_id','active']
    WHEN 'main_admin' THEN ARRAY['user','active']
    WHEN 'app_admin' THEN ARRAY['application','user','active']
    WHEN 'activate' THEN ARRAY['application','prepared','digest','registration_revision','enabled']
    WHEN 'application' THEN ARRAY['application','enabled','registration_revision']
    WHEN 'credential_rotate' THEN ARRAY['application','id','secret_hash','overlap_seconds']
    WHEN 'credential_revoke' THEN ARRAY['application','id']
    WHEN 'sessions' THEN ARRAY['user'] ELSE NULL END;
  IF allowed_keys IS NULL OR EXISTS(SELECT 1 FROM jsonb_object_keys(p) k WHERE NOT k=ANY(allowed_keys)) THEN
    RAISE EXCEPTION 'central_invalid_fields' USING ERRCODE='22023'; END IF;
  target := (p->>'user')::uuid; identifier := coalesce((p->>'id')::uuid,gen_random_uuid());
  enabled := coalesce((p->>'active')::boolean,true);
  IF target IS NOT NULL AND NOT EXISTS(SELECT 1 FROM central_profile WHERE user_id=target) THEN
    RAISE EXCEPTION 'central_unknown_user' USING ERRCODE='22023'; END IF;
  IF NOT is_main AND target=actor THEN RAISE EXCEPTION 'central_self_change' USING ERRCODE='42501'; END IF;
  CASE op
  WHEN 'user' THEN
    IF p->>'username' !~ '^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,63}$' OR coalesce(length(p->>'name'),0) NOT BETWEEN 1 AND 150
      OR EXISTS(SELECT 1 FROM ownership_user WHERE lower(username)=lower(p->>'username')) THEN
      RAISE EXCEPTION 'central_invalid_user' USING ERRCODE='22023'; END IF;
    INSERT INTO ownership_user(id,created_at,archived_at,password,last_login,username,is_active)
      VALUES(identifier,clock_timestamp(),NULL,'!'||gen_random_uuid()::text,NULL,p->>'username',true);
    INSERT INTO account_security_accountsecurity(user_id,version,recovery_required) VALUES(identifier,1,false);
    INSERT INTO central_profile(user_id,display_name,assignment_revision) VALUES(identifier,p->>'name',1);
    INSERT INTO account_security_securityevent(user_id,kind,occurred_at) VALUES(identifier,'basework_personal_created',clock_timestamp());
    result := jsonb_build_object('user',identifier);
  WHEN 'profile' THEN
    IF coalesce(length(p->>'name'),0) NOT BETWEEN 1 AND 150 THEN RAISE EXCEPTION 'central_invalid_name' USING ERRCODE='22023'; END IF;
    UPDATE central_profile SET display_name=p->>'name' WHERE user_id=target;
  WHEN 'block' THEN
    UPDATE ownership_user SET is_active=enabled WHERE id=target;
    affected := ARRAY[target];
  WHEN 'sessions' THEN affected := ARRAY[target];
  WHEN 'invitation' THEN
    IF EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=target AND revoked_at IS NULL)
      OR NOT EXISTS(SELECT 1 FROM ownership_user WHERE id=target AND is_active AND archived_at IS NULL)
      OR p->>'code_hash' !~ '^[a-f0-9]{64}$' OR p->>'unusable_password' NOT LIKE '!%'
      OR (p->>'ttl')::integer NOT BETWEEN 1 AND 1800 THEN
      RAISE EXCEPTION 'central_invitation_denied' USING ERRCODE='42501'; END IF;
    UPDATE central_invitation SET revoked_at=clock_timestamp() WHERE user_id=target AND revoked_at IS NULL AND used_at IS NULL;
    UPDATE ownership_user SET password=p->>'unusable_password' WHERE id=target;
    INSERT INTO central_invitation(id,user_id,code_hash,created_at,expires_at,used_at,revoked_at)
      VALUES(identifier,target,p->>'code_hash',clock_timestamp(),clock_timestamp()+make_interval(secs=>(p->>'ttl')::integer),NULL,NULL);
    affected := ARRAY[target]; result := jsonb_build_object('invitation',identifier);
  WHEN 'group' THEN
    IF coalesce(length(p->>'name'),0) NOT BETWEEN 1 AND 150 OR jsonb_typeof(p->'members') IS DISTINCT FROM 'array'
      OR jsonb_array_length(p->'members')>1000 THEN RAISE EXCEPTION 'central_invalid_group' USING ERRCODE='22023'; END IF;
    SELECT array_agg(user_id) INTO affected FROM central_groupmember WHERE group_id=identifier AND active;
    INSERT INTO central_group(id,name,active) VALUES(identifier,p->>'name',enabled)
      ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,active=EXCLUDED.active;
    UPDATE central_groupmember SET active=false WHERE group_id=identifier;
    FOR who IN SELECT value::uuid FROM jsonb_array_elements_text(p->'members') LOOP
      IF NOT EXISTS(SELECT 1 FROM central_profile WHERE user_id=who) THEN RAISE EXCEPTION 'central_unknown_user' USING ERRCODE='22023'; END IF;
      INSERT INTO central_groupmember(group_id,user_id,active) VALUES(identifier,who,true)
        ON CONFLICT(group_id,user_id) DO UPDATE SET active=true;
      affected := array_append(affected,who);
    END LOOP;
    result := jsonb_build_object('id',identifier);
  WHEN 'role' THEN
    SELECT a.manifest INTO v_manifest FROM central_application a WHERE a.id=app;
    IF v_manifest IS NULL OR app='basework' OR p->>'code' !~ '^[a-z][a-z0-9_]{0,63}$'
      OR p->>'code'='application_admin' OR coalesce(length(p->>'name'),0) NOT BETWEEN 1 AND 150
      OR jsonb_typeof(p->'actions') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'actions')>64
      OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(p->'actions') x WHERE NOT (v_manifest->'delegable_actions' ? x)) THEN
      RAISE EXCEPTION 'central_invalid_role' USING ERRCODE='22023'; END IF;
    IF EXISTS(SELECT 1 FROM central_role WHERE id=identifier AND (application_id<>app OR NOT delegable OR code<>p->>'code')) THEN
      RAISE EXCEPTION 'central_role_immutable' USING ERRCODE='42501'; END IF;
    SELECT array_agg(DISTINCT coalesce(a.user_id,m.user_id)) INTO affected FROM central_assignment a
      LEFT JOIN central_groupmember m ON m.group_id=a.group_id AND m.active WHERE a.role_id=identifier AND a.active;
    INSERT INTO central_role(id,application_id,code,name,actions,delegable,active)
      VALUES(identifier,app,p->>'code',p->>'name',p->'actions',true,enabled)
      ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,actions=EXCLUDED.actions,active=EXCLUDED.active;
    result := jsonb_build_object('id',identifier);
  WHEN 'assignment' THEN
    v_role := (p->>'role')::uuid; v_group := (p->>'group')::uuid;
    IF NOT is_main AND v_group IS NOT NULL AND EXISTS(SELECT 1 FROM central_groupmember WHERE group_id=v_group AND user_id=actor AND active) THEN
      RAISE EXCEPTION 'central_self_change' USING ERRCODE='42501'; END IF;
    scope_type := coalesce(p->>'scope_type',''); scope_id := coalesce(p->>'scope_id','');
    PERFORM central_scope(app,scope_type,scope_id);
    IF (target IS NULL)=(v_group IS NULL) OR NOT EXISTS(SELECT 1 FROM central_role WHERE id=v_role AND application_id=app AND delegable AND active)
      OR (v_group IS NOT NULL AND NOT EXISTS(SELECT 1 FROM central_group WHERE id=v_group AND active)) THEN
      RAISE EXCEPTION 'central_assignment_denied' USING ERRCODE='42501'; END IF;
    IF EXISTS(SELECT 1 FROM central_assignment WHERE id=identifier AND
      (role_id IS DISTINCT FROM v_role OR user_id IS DISTINCT FROM target OR central_assignment.group_id IS DISTINCT FROM v_group)) THEN
      RAISE EXCEPTION 'central_assignment_immutable' USING ERRCODE='42501'; END IF;
    INSERT INTO central_assignment(id,role_id,user_id,group_id,scope_type,scope_id,active)
      VALUES(identifier,v_role,target,v_group,scope_type,scope_id,enabled)
      ON CONFLICT(id) DO UPDATE SET scope_type=EXCLUDED.scope_type,scope_id=EXCLUDED.scope_id,active=EXCLUDED.active;
    IF target IS NOT NULL THEN affected:=ARRAY[target]; ELSE
      SELECT array_agg(user_id) INTO affected FROM central_groupmember WHERE central_groupmember.group_id=v_group AND active; END IF;
    result := jsonb_build_object('id',identifier);
  WHEN 'rule' THEN
    scope_type := coalesce(p->>'scope_type',''); scope_id := coalesce(p->>'scope_id','');
    PERFORM central_scope(app,scope_type,scope_id);
    IF target IS NULL OR p->>'effect' NOT IN ('allow','deny') OR NOT EXISTS(SELECT 1 FROM central_application ca
        WHERE ca.id=app AND ca.manifest->'actions' ? (p->>'action') AND (is_main OR ca.manifest->'delegable_actions' ? (p->>'action')))
      OR (p->>'effect'='allow' AND NOT EXISTS(SELECT 1 FROM central_application ca WHERE ca.id=app AND ca.manifest->'delegable_actions' ? (p->>'action'))) THEN
      RAISE EXCEPTION 'central_rule_denied' USING ERRCODE='42501'; END IF;
    IF EXISTS(SELECT 1 FROM central_personalrule WHERE id=identifier AND
      (user_id<>target OR application_id<>app OR action<>p->>'action' OR effect<>p->>'effect')) THEN
      RAISE EXCEPTION 'central_rule_immutable' USING ERRCODE='42501'; END IF;
    INSERT INTO central_personalrule(id,user_id,application_id,action,effect,scope_type,scope_id,active)
      VALUES(identifier,target,app,p->>'action',p->>'effect',scope_type,scope_id,enabled)
      ON CONFLICT(id) DO UPDATE SET scope_type=EXCLUDED.scope_type,scope_id=EXCLUDED.scope_id,active=EXCLUDED.active;
    affected := ARRAY[target]; result := jsonb_build_object('id',identifier);
  WHEN 'main_admin' THEN
    IF enabled THEN
      IF NOT EXISTS(SELECT 1 FROM ownership_user u JOIN account_security_authenticator a ON a.user_id=u.id
        WHERE u.id=target AND u.is_active AND u.archived_at IS NULL AND u.password NOT LIKE '!%' AND a.confirmed AND a.revoked_at IS NULL) THEN
        RAISE EXCEPTION 'central_mfa_enrollment_required' USING ERRCODE='42501'; END IF;
      INSERT INTO basework_administrator(id,user_id,created_at,revoked_at)
        SELECT gen_random_uuid(),target,clock_timestamp(),NULL WHERE NOT EXISTS(
          SELECT 1 FROM basework_administrator WHERE user_id=target AND revoked_at IS NULL);
      INSERT INTO central_assignment(id,role_id,user_id,group_id,scope_type,scope_id,active)
        SELECT gen_random_uuid(),r.id,target,NULL,'','',true FROM central_role r WHERE r.application_id='basework' AND r.code='main_admin'
          AND NOT EXISTS(SELECT 1 FROM central_assignment a WHERE a.user_id=target AND a.role_id=r.id AND a.active);
    ELSE
      UPDATE basework_administrator SET revoked_at=clock_timestamp() WHERE user_id=target AND revoked_at IS NULL;
      UPDATE central_assignment SET active=false WHERE user_id=target AND role_id IN(
        SELECT id FROM central_role WHERE application_id='basework' AND code='main_admin');
    END IF;
    affected := ARRAY[target];
  WHEN 'app_admin' THEN
    IF app='basework' OR NOT EXISTS(SELECT 1 FROM central_application WHERE id=app) THEN
      RAISE EXCEPTION 'central_unknown_application' USING ERRCODE='22023'; END IF;
    INSERT INTO central_appadministrator(id,user_id,application_id,active) VALUES(identifier,target,app,enabled)
      ON CONFLICT(user_id,application_id) DO UPDATE SET active=EXCLUDED.active;
    affected := ARRAY[target];
  WHEN 'activate' THEN
    SELECT a.manifest INTO v_manifest FROM central_preparedmanifest a
      WHERE a.id=(p->>'prepared')::uuid AND a.application_id=app AND a.digest=p->>'digest';
    IF v_manifest IS NULL OR v_manifest->>'contract_major'<>'1' THEN
      RAISE EXCEPTION 'central_contract_incompatible' USING ERRCODE='22023'; END IF;
    UPDATE central_application SET manifest=v_manifest,enabled=(p->>'enabled')::boolean,
      registration_revision=registration_revision+1,generation=generation+1,updated_at=clock_timestamp(),updated_by_id=actor
      WHERE id=app AND registration_revision=(p->>'registration_revision')::bigint;
    IF NOT FOUND THEN RAISE EXCEPTION 'central_stale_registration' USING ERRCODE='40001'; END IF;
    UPDATE central_applicationsession SET revoked_at=clock_timestamp() WHERE application_id=app AND revoked_at IS NULL;
  WHEN 'application' THEN
    IF app='basework' THEN RAISE EXCEPTION 'central_protected_application' USING ERRCODE='42501'; END IF;
    UPDATE central_application SET enabled=(p->>'enabled')::boolean,registration_revision=registration_revision+1,
      generation=generation+1,updated_at=clock_timestamp(),updated_by_id=actor
      WHERE id=app AND registration_revision=(p->>'registration_revision')::bigint;
    IF NOT FOUND THEN RAISE EXCEPTION 'central_stale_registration' USING ERRCODE='40001'; END IF;
    UPDATE central_applicationsession SET revoked_at=clock_timestamp() WHERE application_id=app AND revoked_at IS NULL;
  WHEN 'credential_rotate' THEN
    IF app='basework' OR p->>'secret_hash' !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p->'overlap_seconds') IS DISTINCT FROM 'number'
      OR p->>'overlap_seconds' !~ '^(0|[1-9][0-9]{0,2})$'
      OR (p->>'overlap_seconds')::integer NOT BETWEEN 0 AND 300 THEN
      RAISE EXCEPTION 'central_invalid_credential' USING ERRCODE='22023'; END IF;
    UPDATE central_servicecredential SET expires_at=least(coalesce(expires_at,'infinity'),
      clock_timestamp()+make_interval(secs=>(p->>'overlap_seconds')::integer)) WHERE application_id=app AND revoked_at IS NULL;
    INSERT INTO central_servicecredential(id,application_id,secret_hash,created_at,expires_at,revoked_at)
      VALUES(identifier,app,p->>'secret_hash',clock_timestamp(),NULL,NULL);
    result := jsonb_build_object('credential_id',identifier);
  WHEN 'credential_revoke' THEN
    UPDATE central_servicecredential SET revoked_at=clock_timestamp() WHERE id=identifier AND application_id=app AND revoked_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'central_unknown_credential' USING ERRCODE='22023'; END IF;
    UPDATE central_applicationsession SET revoked_at=clock_timestamp() WHERE credential_id=identifier AND revoked_at IS NULL;
  END CASE;
  FOR who IN SELECT DISTINCT x FROM unnest(affected) x WHERE x IS NOT NULL ORDER BY x LOOP PERFORM central_revoke(who); END LOOP;
  IF had_admin THEN PERFORM central_remaining_admin(); END IF;
  UPDATE central_revision SET value=value+1 WHERE id=1 RETURNING value INTO rev;
  safe_details := p - ARRAY['code_hash','unusable_password','secret_hash'];
  INSERT INTO central_audit(id,revision,actor_id,operation,application_id,details,occurred_at)
    VALUES(gen_random_uuid(),rev,actor,op,CASE WHEN EXISTS(SELECT 1 FROM central_application WHERE id=app) THEN app END,
      safe_details || result,clock_timestamp());
  RETURN result || jsonb_build_object('revision',rev);
END $$;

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
    OR code_hash !~ '^[a-f0-9]{64}$' OR p->>'challenge' !~ '^[a-f0-9]{64}$'
    OR p->>'channel' !~ '^[a-zA-Z0-9_-]{32,64}$' OR p->>'attempt' !~ '^[a-zA-Z0-9_-]{32,64}$' THEN
    RAISE EXCEPTION 'central_launch_denied' USING ERRCODE='42501'; END IF;
  INSERT INTO central_handoff(id,code_hash,application_id,session_id,origin,attempt,challenge,channel,
      assignment_revision,application_generation,expires_at,used_at)
    VALUES(gen_random_uuid(),code_hash,a.id,sid,p->>'origin',p->>'attempt',p->>'challenge',p->>'channel',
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
  RETURN jsonb_build_object('sub',who,'name',pr.display_name,'aud',app,'v',1,'credential_id',credential,
    'assignment_revision',pr.assignment_revision,'session_generation',s.version,'expires_at',expires);
END $$;

CREATE OR REPLACE FUNCTION public.central_authorize(p jsonb, token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE app text := central_service(); g central_applicationsession; who uuid; result jsonb;
BEGIN
  SELECT * INTO g FROM central_applicationsession q WHERE q.token_hash=central_authorize.token_hash AND q.application_id=app;
  who := central_live_session(g.session_id);
  IF g.id IS NULL OR who IS NULL OR g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp()
    OR p->>'aud' IS DISTINCT FROM app OR jsonb_typeof(p->'contract') IS DISTINCT FROM 'number' OR p->>'contract' IS DISTINCT FROM '1' OR p->>'sub' IS DISTINCT FROM who::text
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

