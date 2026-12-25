-- Подписанный SQL остаётся обязательным; все операции ограничены конкретными функциями.
CREATE FUNCTION public.central_has(who uuid, app text, act text, rt text DEFAULT '', rid text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb; sources jsonb; manifest jsonb;
BEGIN
  SELECT a.manifest INTO manifest FROM central_application a WHERE a.id=app AND a.enabled;
  IF manifest IS NULL THEN RETURN jsonb_build_object('allowed',false,'reason_code','application_disabled','sources','[]'::jsonb); END IF;
  IF NOT (manifest->'actions' ? act) THEN RETURN jsonb_build_object('allowed',false,'reason_code','unknown_action','sources','[]'::jsonb); END IF;
  IF NOT EXISTS(SELECT 1 FROM ownership_user WHERE id=who AND is_active AND archived_at IS NULL) THEN
    RETURN jsonb_build_object('allowed',false,'reason_code','account_blocked','sources','[]'::jsonb);
  END IF;
  SELECT jsonb_agg(jsonb_build_object('kind','personal_deny','id',p.id)) INTO sources
    FROM central_personalrule p WHERE p.user_id=who AND p.application_id=app AND p.action=act
      AND p.effect='deny' AND p.active AND (p.scope_type='' OR (p.scope_type=rt AND p.scope_id=rid));
  IF sources IS NOT NULL THEN RETURN jsonb_build_object('allowed',false,'reason_code','personal_deny','sources',sources); END IF;
  SELECT jsonb_agg(source ORDER BY source->>'id') INTO sources FROM (
    SELECT jsonb_build_object('kind',CASE WHEN a.group_id IS NULL THEN 'role' ELSE 'group' END,
      'id',a.id,'role',r.name,'group',g.name) source
      FROM central_assignment a JOIN central_role r ON r.id=a.role_id
      LEFT JOIN central_group g ON g.id=a.group_id
      WHERE a.active AND r.active AND r.application_id=app AND r.actions ? act
        AND (a.scope_type='' OR (a.scope_type=rt AND a.scope_id=rid))
        AND (a.user_id=who OR (g.active AND EXISTS(SELECT 1 FROM central_groupmember m
          WHERE m.group_id=g.id AND m.user_id=who AND m.active)))
    UNION ALL
    SELECT jsonb_build_object('kind','personal_allow','id',p.id) FROM central_personalrule p
      WHERE p.user_id=who AND p.application_id=app AND p.action=act AND p.effect='allow'
        AND p.active AND (p.scope_type='' OR (p.scope_type=rt AND p.scope_id=rid))
    UNION ALL
    SELECT jsonb_build_object('kind','application_admin','id',a.id,'role',r.name)
      FROM central_appadministrator a JOIN central_role r ON r.application_id=a.application_id
      AND r.code='application_admin' AND NOT r.delegable AND r.active
      WHERE a.user_id=who AND a.application_id=app AND a.active AND r.actions ? act
  ) granted;
  RETURN jsonb_build_object('allowed',sources IS NOT NULL,'reason_code',CASE WHEN sources IS NULL THEN 'no_assignment' ELSE 'allowed' END,
                            'sources',coalesce(sources,'[]'::jsonb));
END $$;

CREATE FUNCTION public.central_decision(who uuid, app text, act text, rt text DEFAULT '', rid text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE opening jsonb; result jsonb;
BEGIN
  opening := central_has(who,app,'open','','');
  IF NOT (opening->>'allowed')::boolean THEN
    RETURN opening || jsonb_build_object('required_action','open');
  END IF;
  result := central_has(who,app,act,rt,rid);
  RETURN result || jsonb_build_object('subject_uuid',who,'application',app,'action',act,
    'resource',jsonb_build_object('type',rt,'id',rid),'assignment_revision',
    (SELECT assignment_revision FROM central_profile WHERE user_id=who),
    'evaluated_at',clock_timestamp(),'valid_until',clock_timestamp());
END $$;

CREATE FUNCTION public.central_live_session(sid uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE who uuid; at_time timestamptz := clock_timestamp();
BEGIN
  SELECT u.id INTO who FROM account_security_accountsession s
    JOIN ownership_user u ON u.id=s.user_id JOIN account_security_accountsecurity st ON st.user_id=u.id
    WHERE s.id=sid AND u.is_active AND u.archived_at IS NULL AND u.password NOT LIKE '!%'
      AND s.level='full' AND s.revoked_at IS NULL AND s.version=st.version AND NOT st.recovery_required
      AND s.expires_at>at_time AND s.last_seen>at_time-interval '1 hour'
      AND NOT EXISTS(SELECT 1 FROM accounts_accountcontact c WHERE c.user_id=u.id AND c.activated_at IS NULL)
      AND (s.authenticator_id IS NULL OR EXISTS(SELECT 1 FROM account_security_authenticator a
        WHERE a.id=s.authenticator_id AND a.user_id=u.id AND a.confirmed AND a.revoked_at IS NULL))
      AND (s.authenticator_id IS NOT NULL OR NOT (
        EXISTS(SELECT 1 FROM basework_administrator a WHERE a.user_id=u.id AND a.revoked_at IS NULL)
        OR EXISTS(SELECT 1 FROM account_security_authenticator a WHERE a.user_id=u.id AND a.confirmed AND a.revoked_at IS NULL)))
      AND (NOT EXISTS(SELECT 1 FROM basework_administrator a WHERE a.user_id=u.id AND a.revoked_at IS NULL)
        OR (s.created_at>at_time-interval '4 hours' AND s.last_seen>at_time-interval '15 minutes'))
      AND (s.trusted_device_id IS NULL OR EXISTS(SELECT 1 FROM account_security_trusteddevice d
        JOIN account_security_authenticator a ON a.id=d.authenticator_id WHERE d.id=s.trusted_device_id
        AND d.user_id=u.id AND d.revoked_at IS NULL AND d.version=st.version AND d.credential_hash=s.credential_hash
        AND d.expires_at>at_time AND a.user_id=u.id AND a.confirmed AND a.revoked_at IS NULL))
      AND NOT EXISTS(SELECT 1 FROM basework_federatedsession f JOIN basework_identitybinding b ON b.id=f.binding_id
        WHERE f.session_id=s.id AND (b.revoked_at IS NOT NULL OR b.user_id<>u.id));
  RETURN who;
END $$;

CREATE FUNCTION public.central_actor(app text, act text, changing boolean DEFAULT true) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c jsonb := mw_isolation.claims(); actor uuid; sid uuid;
BEGIN
  IF c IS NULL OR c->>'kind' IS DISTINCT FROM 'control' OR current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE='42501';
  END IF;
  actor := (c->>'user')::uuid; sid := (c->>'session')::uuid;
  IF actor IS NULL OR central_live_session(sid) IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'central_session_invalid' USING ERRCODE='42501';
  END IF;
  IF app='basework' THEN
    IF NOT EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=actor AND revoked_at IS NULL) THEN
      RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM central_appadministrator WHERE user_id=actor AND application_id=app AND active) THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE='42501';
  END IF;
  IF NOT (central_decision(actor,app,act)->>'allowed')::boolean THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  IF changing AND NOT EXISTS(SELECT 1 FROM account_security_accountsession WHERE id=sid
      AND password_confirmed_at>clock_timestamp()-interval '5 minutes'
      AND (app<>'basework' OR factor_confirmed_at>clock_timestamp()-interval '5 minutes')) THEN
    RAISE EXCEPTION 'central_confirmation_required' USING ERRCODE='P0001'; END IF;
  RETURN actor;
END $$;

CREATE FUNCTION public.central_revoke(who uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE at_time timestamptz := clock_timestamp();
BEGIN
  PERFORM id FROM ownership_user WHERE id=who FOR UPDATE;
  UPDATE central_profile SET assignment_revision=assignment_revision+1 WHERE user_id=who;
  UPDATE account_security_accountsecurity SET version=version+1 WHERE user_id=who;
  UPDATE account_security_accountsession SET revoked_at=at_time WHERE user_id=who AND revoked_at IS NULL;
  UPDATE account_security_trusteddevice SET revoked_at=at_time WHERE user_id=who AND revoked_at IS NULL;
  UPDATE account_security_exportpermit SET revoked_at=at_time WHERE user_id=who AND revoked_at IS NULL;
  UPDATE central_applicationsession SET revoked_at=at_time WHERE revoked_at IS NULL
    AND session_id IN (SELECT id FROM account_security_accountsession WHERE user_id=who);
END $$;

CREATE FUNCTION public.central_remaining_admin() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM basework_administrator b JOIN ownership_user u ON u.id=b.user_id
    WHERE b.revoked_at IS NULL AND u.is_active AND u.archived_at IS NULL AND u.password NOT LIKE '!%'
      AND EXISTS(SELECT 1 FROM account_security_authenticator a WHERE a.user_id=u.id AND a.confirmed AND a.revoked_at IS NULL)
      AND (central_decision(u.id,'basework','users.manage')->>'allowed')::boolean
      AND (central_decision(u.id,'basework','permissions.assign')->>'allowed')::boolean
      AND (central_decision(u.id,'basework','application_admins.manage')->>'allowed')::boolean) THEN
    RAISE EXCEPTION 'central_last_administrator' USING ERRCODE='23514';
  END IF;
END $$;

CREATE FUNCTION public.central_main_lock() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(71421411);
  RETURN NEW;
END $$;
CREATE FUNCTION public.central_main_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF (TG_TABLE_NAME='basework_administrator') OR EXISTS(
      SELECT 1 FROM basework_administrator WHERE user_id=NEW.id AND revoked_at IS NULL) THEN
    PERFORM central_remaining_admin();
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.central_scope(app text, rt text, rid text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF rt IS NULL OR rid IS NULL OR length(rt)>64 OR length(rid)>128
    OR (rt='' AND rid<>'') OR (rt<>'' AND (rid='' OR NOT EXISTS(
      SELECT 1 FROM central_application WHERE id=app AND manifest->'resource_types' ? rt))) THEN
    RAISE EXCEPTION 'central_invalid_scope' USING ERRCODE='22023'; END IF;
END $$;

CREATE FUNCTION public.central_apply(op text, p jsonb, expected bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE actor uuid; c jsonb := mw_isolation.claims(); app text; act text; rev bigint; target uuid;
  identifier uuid; v_role uuid; v_group uuid; scope_type text; scope_id text; enabled boolean;
  affected uuid[] := ARRAY[]::uuid[]; who uuid; old jsonb; result jsonb := '{}'::jsonb;
  manifest jsonb; allowed_keys text[]; is_main boolean; had_admin boolean; safe_details jsonb;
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
    SELECT a.manifest INTO manifest FROM central_application a WHERE a.id=app;
    IF manifest IS NULL OR app='basework' OR p->>'code' !~ '^[a-z][a-z0-9_]{0,63}$'
      OR p->>'code'='application_admin' OR coalesce(length(p->>'name'),0) NOT BETWEEN 1 AND 150
      OR jsonb_typeof(p->'actions') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'actions')>64
      OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(p->'actions') x WHERE NOT (manifest->'delegable_actions' ? x)) THEN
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
    SELECT a.manifest INTO manifest FROM central_preparedmanifest a
      WHERE a.id=(p->>'prepared')::uuid AND a.application_id=app AND a.digest=p->>'digest';
    IF manifest IS NULL OR manifest->>'contract_major'<>'1' THEN
      RAISE EXCEPTION 'central_contract_incompatible' USING ERRCODE='22023'; END IF;
    UPDATE central_application SET manifest=central_apply.manifest,enabled=(p->>'enabled')::boolean,
      registration_revision=registration_revision+1,generation=generation+1,updated_at=clock_timestamp(),updated_by=actor
      WHERE id=app AND registration_revision=(p->>'registration_revision')::bigint;
    IF NOT FOUND THEN RAISE EXCEPTION 'central_stale_registration' USING ERRCODE='40001'; END IF;
    UPDATE central_applicationsession SET revoked_at=clock_timestamp() WHERE application_id=app AND revoked_at IS NULL;
  WHEN 'application' THEN
    IF app='basework' THEN RAISE EXCEPTION 'central_protected_application' USING ERRCODE='42501'; END IF;
    UPDATE central_application SET enabled=(p->>'enabled')::boolean,registration_revision=registration_revision+1,
      generation=generation+1,updated_at=clock_timestamp(),updated_by=actor
      WHERE id=app AND registration_revision=(p->>'registration_revision')::bigint;
    IF NOT FOUND THEN RAISE EXCEPTION 'central_stale_registration' USING ERRCODE='40001'; END IF;
    UPDATE central_applicationsession SET revoked_at=clock_timestamp() WHERE application_id=app AND revoked_at IS NULL;
  WHEN 'credential_rotate' THEN
    IF app='basework' OR p->>'secret_hash' !~ '^[a-f0-9]{64}$' OR (p->>'overlap_seconds')::integer NOT BETWEEN 0 AND 300 THEN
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
