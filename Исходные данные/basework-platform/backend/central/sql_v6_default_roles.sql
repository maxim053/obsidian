CREATE OR REPLACE FUNCTION public.central_history_state(op text, p jsonb, identifier uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb; target uuid := (p->>'user')::uuid; app text := p->>'application';
BEGIN
  CASE op
  WHEN 'user' THEN
    SELECT jsonb_build_object('user',u.id,'username',u.username,'name',s.display_name,'active',u.is_active)
      INTO result FROM ownership_user u JOIN central_profile s ON s.user_id=u.id WHERE u.id=identifier;
  WHEN 'profile' THEN
    SELECT jsonb_build_object('user',user_id,'name',display_name) INTO result FROM central_profile WHERE user_id=target;
  WHEN 'block' THEN
    SELECT jsonb_build_object('user',id,'active',is_active) INTO result FROM ownership_user WHERE id=target;
  WHEN 'group' THEN
    SELECT jsonb_build_object('id',g.id,'name',g.name,'active',g.active,'members',coalesce(
      (SELECT jsonb_agg(m.user_id::text ORDER BY m.user_id::text) FROM central_groupmember m
       WHERE m.group_id=g.id AND m.active),'[]'::jsonb)) INTO result FROM central_group g WHERE g.id=identifier;
  WHEN 'role' THEN
    SELECT jsonb_build_object('id',id,'application',application_id,'code',code,'name',name,'actions',actions,'active',active)
      INTO result FROM central_role WHERE id=identifier;
  WHEN 'default_roles' THEN
    SELECT jsonb_build_object('roles',coalesce(
      (SELECT jsonb_agg(d.role_id::text ORDER BY d.role_id::text)
         FROM central_defaultrole d
         JOIN central_role r ON r.id=d.role_id
        WHERE d.active AND r.active AND r.delegable AND r.application_id<>'basework'),'[]'::jsonb))
      INTO result;
  WHEN 'assignment' THEN
    SELECT jsonb_build_object('id',id,'application',app,'role',role_id,'user',user_id,'group',group_id,
      'scope_type',scope_type,'scope_id',scope_id,'active',active) INTO result FROM central_assignment WHERE id=identifier;
  WHEN 'rule' THEN
    SELECT jsonb_build_object('id',id,'application',application_id,'user',user_id,'action',action,'effect',effect,
      'scope_type',scope_type,'scope_id',scope_id,'active',active) INTO result FROM central_personalrule WHERE id=identifier;
  WHEN 'main_admin','administrator' THEN
    SELECT jsonb_build_object('user',target,'active',true,'is_primary',is_primary) INTO result
      FROM basework_administrator WHERE user_id=target AND revoked_at IS NULL;
    IF result IS NULL THEN result:=jsonb_build_object('user',target,'active',false,'is_primary',NULL); END IF;
  WHEN 'app_admin' THEN
    SELECT jsonb_build_object('user',target,'application',app,'active',coalesce((
      SELECT active FROM central_appadministrator WHERE user_id=target AND application_id=app),false)) INTO result;
  WHEN 'application','activate' THEN
    SELECT jsonb_build_object('application',id,'enabled',enabled,'registration_revision',registration_revision,'manifest',manifest)
      INTO result FROM central_application WHERE id=app;
  ELSE
    RETURN NULL;
  END CASE;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION public.central_apply(op text, p jsonb, expected bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE actor uuid; c jsonb := mw_isolation.claims(); app text; act text; rev bigint; target uuid;
  identifier uuid; v_role uuid; v_group uuid; scope_type text; scope_id text; enabled boolean;
  affected uuid[] := ARRAY[]::uuid[]; who uuid; old jsonb; result jsonb := '{}'::jsonb;
  v_manifest jsonb; allowed_keys text[]; is_main boolean; is_primary_actor boolean;
  had_admin boolean; safe_details jsonb; before_state jsonb; after_state jsonb;
  v_default_roles uuid[];
BEGIN
  IF c IS NULL OR jsonb_typeof(p)<>'object' OR octet_length(p::text)>32768 THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(71421411);
  SELECT value INTO rev FROM central_revision WHERE id=1 FOR UPDATE;
  IF expected IS DISTINCT FROM rev THEN RAISE EXCEPTION 'central_stale_revision' USING ERRCODE='40001'; END IF;
  had_admin := EXISTS(SELECT 1 FROM basework_administrator WHERE revoked_at IS NULL);
  app := coalesce(p->>'application','basework');
  is_main := EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=(c->>'user')::uuid AND revoked_at IS NULL);
  is_primary_actor := EXISTS(SELECT 1 FROM basework_administrator
    WHERE user_id=(c->>'user')::uuid AND revoked_at IS NULL AND is_primary);
  act := CASE op WHEN 'group' THEN 'groups.manage' WHEN 'role' THEN 'permissions.assign'
    WHEN 'default_roles' THEN 'permissions.assign'
    WHEN 'assignment' THEN 'permissions.assign' WHEN 'rule' THEN 'permissions.assign'
    WHEN 'main_admin' THEN 'application_admins.manage' WHEN 'administrator' THEN 'application_admins.manage'
    WHEN 'app_admin' THEN 'application_admins.manage'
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
    WHEN 'user' THEN ARRAY['id','username','name','roles']
    WHEN 'profile' THEN ARRAY['user','name']
    WHEN 'block' THEN ARRAY['user','active']
    WHEN 'invitation' THEN ARRAY['user','code_hash','ttl','unusable_password']
    WHEN 'group' THEN ARRAY['id','name','members','active']
    WHEN 'role' THEN ARRAY['id','application','code','name','actions','active']
    WHEN 'default_roles' THEN ARRAY['roles']
    WHEN 'assignment' THEN ARRAY['id','application','role','user','group','scope_type','scope_id','active']
    WHEN 'rule' THEN ARRAY['id','application','user','action','effect','scope_type','scope_id','active']
    WHEN 'main_admin' THEN ARRAY['user','active']
    WHEN 'administrator' THEN ARRAY['user','active']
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
  IF NOT is_primary_actor THEN
    IF op IN ('main_admin','administrator','default_roles','activate','application','credential_rotate','credential_revoke') OR
      EXISTS(SELECT 1 FROM basework_administrator b WHERE b.user_id=target AND b.revoked_at IS NULL AND b.is_primary) OR
      (op='group' AND (EXISTS(SELECT 1 FROM central_groupmember m JOIN basework_administrator b ON b.user_id=m.user_id
          WHERE m.group_id=identifier AND m.active AND b.revoked_at IS NULL AND b.is_primary)
        OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p->'members')='array'
          THEN p->'members' ELSE '[]'::jsonb END) x JOIN basework_administrator b ON b.user_id::text=x.value
          WHERE b.revoked_at IS NULL AND b.is_primary))) OR
      (op='assignment' AND EXISTS(SELECT 1 FROM central_groupmember m JOIN basework_administrator b ON b.user_id=m.user_id
          WHERE m.group_id=(p->>'group')::uuid AND m.active AND b.revoked_at IS NULL AND b.is_primary)) OR
      (op='role' AND EXISTS(SELECT 1 FROM central_assignment a JOIN basework_administrator b
          ON b.revoked_at IS NULL AND b.is_primary AND (a.user_id=b.user_id OR EXISTS(
            SELECT 1 FROM central_groupmember m WHERE m.group_id=a.group_id AND m.user_id=b.user_id AND m.active))
          WHERE a.role_id=identifier AND a.active)) THEN
      RAISE EXCEPTION 'central_primary_protected' USING ERRCODE='42501';
    END IF;
  END IF;
  before_state := central_history_state(op,p,identifier);
  CASE op
  WHEN 'user' THEN
    IF p->>'username' !~ '^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,63}$' OR coalesce(length(p->>'name'),0) NOT BETWEEN 1 AND 150
      OR EXISTS(SELECT 1 FROM ownership_user WHERE lower(username)=lower(p->>'username')) THEN
      RAISE EXCEPTION 'central_invalid_user' USING ERRCODE='22023'; END IF;
    IF p ? 'roles' THEN
      IF jsonb_typeof(p->'roles') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'roles')>64
        OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(p->'roles') x
                   WHERE x.value !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      OR NOT EXISTS(SELECT 1 FROM central_role r
                                     WHERE r.id=x.value::uuid AND r.application_id<>'basework' AND r.delegable AND r.active))
        OR (SELECT count(*) FROM jsonb_array_elements_text(p->'roles') x)
           <> (SELECT count(DISTINCT lower(x.value)) FROM jsonb_array_elements_text(p->'roles') x) THEN
        RAISE EXCEPTION 'central_invalid_default_roles' USING ERRCODE='22023'; END IF;
      SELECT coalesce(array_agg(DISTINCT x.value::uuid ORDER BY x.value::uuid), ARRAY[]::uuid[])
        INTO v_default_roles FROM jsonb_array_elements_text(p->'roles') x;
    ELSE
      SELECT coalesce(array_agg(d.role_id ORDER BY d.role_id), ARRAY[]::uuid[])
        INTO v_default_roles
        FROM central_defaultrole d
        JOIN central_role r ON r.id=d.role_id
       WHERE d.active AND r.active AND r.delegable AND r.application_id<>'basework';
    END IF;
    INSERT INTO ownership_user(id,created_at,archived_at,password,last_login,username,is_active)
      VALUES(identifier,clock_timestamp(),NULL,'!'||gen_random_uuid()::text,NULL,p->>'username',true);
    INSERT INTO account_security_accountsecurity(user_id,version,recovery_required) VALUES(identifier,1,false);
    INSERT INTO central_profile(user_id,display_name,assignment_revision) VALUES(identifier,p->>'name',1);
    INSERT INTO account_security_securityevent(user_id,kind,occurred_at) VALUES(identifier,'basework_personal_created',clock_timestamp());
    FOREACH v_role IN ARRAY v_default_roles LOOP
      INSERT INTO central_assignment(id,role_id,user_id,group_id,scope_type,scope_id,active)
        VALUES(gen_random_uuid(),v_role,identifier,NULL,'','',true);
    END LOOP;
    result := jsonb_build_object('user',identifier,'assigned_roles',to_jsonb(v_default_roles));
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
    IF NOT enabled THEN
      UPDATE central_defaultrole SET active=false WHERE role_id=identifier AND active;
    END IF;
    result := jsonb_build_object('id',identifier);
  WHEN 'default_roles' THEN
    IF jsonb_typeof(p->'roles') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'roles')>64
      OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(p->'roles') x
                 WHERE x.value !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    OR NOT EXISTS(SELECT 1 FROM central_role r
                                   WHERE r.id=x.value::uuid AND r.application_id<>'basework' AND r.delegable AND r.active))
      OR (SELECT count(*) FROM jsonb_array_elements_text(p->'roles') x)
         <> (SELECT count(DISTINCT lower(x.value)) FROM jsonb_array_elements_text(p->'roles') x) THEN
      RAISE EXCEPTION 'central_invalid_default_roles' USING ERRCODE='22023'; END IF;
    SELECT coalesce(array_agg(DISTINCT x.value::uuid ORDER BY x.value::uuid), ARRAY[]::uuid[])
      INTO v_default_roles FROM jsonb_array_elements_text(p->'roles') x;
    UPDATE central_defaultrole SET active=false WHERE active;
    FOREACH v_role IN ARRAY v_default_roles LOOP
      INSERT INTO central_defaultrole(role_id,active,created_at)
        VALUES(v_role,true,clock_timestamp())
        ON CONFLICT(role_id) DO UPDATE SET active=true;
    END LOOP;
    result := jsonb_build_object('roles',to_jsonb(v_default_roles));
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
    IF EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=target AND revoked_at IS NULL AND NOT is_primary) THEN
      RAISE EXCEPTION 'central_admin_transition_required' USING ERRCODE='22023'; END IF;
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
  WHEN 'administrator' THEN
    IF EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=target AND revoked_at IS NULL AND is_primary) THEN
      RAISE EXCEPTION 'central_primary_protected' USING ERRCODE='42501'; END IF;
    IF enabled THEN
      IF NOT EXISTS(SELECT 1 FROM ownership_user u
        WHERE u.id=target AND u.is_active AND u.archived_at IS NULL AND u.password NOT LIKE '!%') THEN
        RAISE EXCEPTION 'central_invalid_user' USING ERRCODE='22023'; END IF;
      INSERT INTO basework_administrator(id,user_id,created_at,revoked_at,is_primary)
        SELECT gen_random_uuid(),target,clock_timestamp(),NULL,false WHERE NOT EXISTS(
          SELECT 1 FROM basework_administrator WHERE user_id=target AND revoked_at IS NULL);
      INSERT INTO central_role(id,application_id,code,name,actions,delegable,active)
        SELECT gen_random_uuid(),r.application_id,'administrator','Администратор',r.actions,false,true
          FROM central_role r WHERE r.application_id='basework' AND r.code='main_admin'
        ON CONFLICT(application_id,code) DO NOTHING;
      INSERT INTO central_assignment(id,role_id,user_id,group_id,scope_type,scope_id,active)
        SELECT gen_random_uuid(),r.id,target,NULL,'','',true FROM central_role r
        WHERE r.application_id='basework' AND r.code='administrator' AND NOT EXISTS(
          SELECT 1 FROM central_assignment a WHERE a.user_id=target AND a.role_id=r.id AND a.active);
    ELSE
      UPDATE basework_administrator SET revoked_at=clock_timestamp()
        WHERE user_id=target AND revoked_at IS NULL AND NOT is_primary;
      UPDATE central_assignment SET active=false WHERE user_id=target AND role_id IN(
        SELECT id FROM central_role WHERE application_id='basework' AND code='administrator');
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
  FOR who IN SELECT DISTINCT x FROM unnest(affected) x WHERE x IS NOT NULL ORDER BY x LOOP
    IF op IN ('assignment','rule','group','role','app_admin','main_admin','administrator') THEN
      PERFORM central_revoke_access(who);
    ELSE
      PERFORM central_revoke(who);
    END IF;
  END LOOP;
  IF had_admin THEN PERFORM central_remaining_admin(); END IF;
  UPDATE central_revision SET value=value+1 WHERE id=1 RETURNING value INTO rev;
  after_state := central_history_state(op,p,identifier);
  safe_details := p - ARRAY['code_hash','unusable_password','secret_hash'];
  IF before_state IS NOT NULL OR after_state IS NOT NULL THEN
    safe_details := safe_details || jsonb_build_object('before',before_state,'after',after_state);
  END IF;
  INSERT INTO central_audit(id,revision,actor_id,operation,application_id,details,occurred_at)
    VALUES(gen_random_uuid(),rev,actor,op,CASE WHEN EXISTS(SELECT 1 FROM central_application WHERE id=app) THEN app END,
      safe_details || result,clock_timestamp());
  RETURN result || jsonb_build_object('revision',rev);
END $$;

CREATE OR REPLACE FUNCTION public.central_undo(original_id uuid, expected bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c jsonb := mw_isolation.claims(); actor uuid; event central_audit%ROWTYPE; rev bigint;
  identifier uuid; before_state jsonb; after_state jsonb; current_state jsonb;
  inverse_op text; inverse_payload jsonb; prepared_id uuid; prepared_digest text; result jsonb;
BEGIN
  IF c IS NULL THEN RAISE EXCEPTION 'central_denied' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(71421411);
  SELECT value INTO rev FROM central_revision WHERE id=1 FOR UPDATE;
  IF expected IS DISTINCT FROM rev THEN RAISE EXCEPTION 'central_stale_revision' USING ERRCODE='40001'; END IF;
  actor := central_actor('basework','permissions.assign');
  IF NOT EXISTS(SELECT 1 FROM basework_administrator WHERE user_id=actor AND revoked_at IS NULL AND is_primary) THEN
    RAISE EXCEPTION 'central_primary_protected' USING ERRCODE='42501'; END IF;
  SELECT * INTO event FROM central_audit WHERE id=original_id;
  IF NOT FOUND OR event.application_id='bloggers' OR NOT (event.details ? 'before' AND event.details ? 'after') OR
    EXISTS(SELECT 1 FROM central_audit WHERE operation='undo' AND details->>'undo_of'=original_id::text) THEN
    RAISE EXCEPTION 'central_undo_unavailable' USING ERRCODE='22023'; END IF;
  before_state := event.details->'before'; after_state := event.details->'after';
  IF after_state IS NULL OR after_state='null'::jsonb OR before_state=after_state THEN
    RAISE EXCEPTION 'central_undo_unavailable' USING ERRCODE='22023'; END IF;
  identifier := coalesce((event.details->>'id')::uuid,(event.details->>'user')::uuid,gen_random_uuid());
  current_state := central_history_state(event.operation,event.details,identifier);
  IF current_state IS DISTINCT FROM after_state THEN
    RAISE EXCEPTION 'central_undo_conflict' USING ERRCODE='40001'; END IF;

  IF event.operation IN ('group','role') AND EXISTS(SELECT 1 FROM central_audit later
      WHERE later.revision>event.revision AND (later.details->>'group'=identifier::text
        OR later.details->>'role'=identifier::text)) THEN
    RAISE EXCEPTION 'central_undo_conflict' USING ERRCODE='40001'; END IF;
  IF event.operation='default_roles' AND EXISTS(SELECT 1 FROM central_audit later
      WHERE later.revision>event.revision AND (later.operation='default_roles'
        OR (later.operation='role' AND (
          coalesce(before_state->'roles','[]'::jsonb) ? (later.details->>'id')
          OR coalesce(after_state->'roles','[]'::jsonb) ? (later.details->>'id'))))) THEN
    RAISE EXCEPTION 'central_undo_conflict' USING ERRCODE='40001'; END IF;
  IF event.operation='assignment' AND EXISTS(SELECT 1 FROM central_audit later
      WHERE later.revision>event.revision AND ((later.operation='role' AND later.details->>'id'=after_state->>'role')
        OR (later.operation='group' AND later.details->>'id'=after_state->>'group'))) THEN
    RAISE EXCEPTION 'central_undo_conflict' USING ERRCODE='40001'; END IF;
  IF event.operation IN ('application','activate') AND EXISTS(SELECT 1 FROM central_audit later
      WHERE later.revision>event.revision AND later.application_id=event.application_id) THEN
    RAISE EXCEPTION 'central_undo_conflict' USING ERRCODE='40001'; END IF;
  IF event.operation='user' AND EXISTS(SELECT 1 FROM central_audit later WHERE later.revision>event.revision
      AND (later.details->>'user'=identifier::text OR coalesce(later.details->'members','[]'::jsonb) ? identifier::text)) THEN
    RAISE EXCEPTION 'central_undo_conflict' USING ERRCODE='40001'; END IF;

  inverse_op := event.operation;
  CASE event.operation
  WHEN 'user' THEN
    inverse_op:='block'; inverse_payload:=jsonb_build_object('user',identifier,'active',false);
  WHEN 'profile','block','assignment','rule','group','role' THEN
    IF before_state='null'::jsonb THEN
      inverse_payload:=after_state || jsonb_build_object('active',false);
      IF event.operation='group' THEN inverse_payload:=inverse_payload || jsonb_build_object('members','[]'::jsonb); END IF;
    ELSE inverse_payload:=before_state; END IF;
  WHEN 'default_roles' THEN
    IF EXISTS(SELECT 1 FROM jsonb_array_elements_text(coalesce(before_state->'roles','[]'::jsonb)) x
               WHERE NOT EXISTS(SELECT 1 FROM central_role r
                                 WHERE r.id=x.value::uuid AND r.application_id<>'basework' AND r.delegable AND r.active)) THEN
      RAISE EXCEPTION 'central_undo_unavailable' USING ERRCODE='22023'; END IF;
    inverse_payload := jsonb_build_object('roles',coalesce(before_state->'roles','[]'::jsonb));
  WHEN 'main_admin','administrator' THEN
    IF (before_state->>'active')::boolean AND
      (before_state->>'is_primary')::boolean IS DISTINCT FROM (event.operation='main_admin') THEN
      RAISE EXCEPTION 'central_undo_unavailable' USING ERRCODE='22023'; END IF;
    inverse_payload:=jsonb_build_object('user',after_state->>'user','active',(before_state->>'active')::boolean);
  WHEN 'app_admin' THEN
    inverse_payload:=before_state;
  WHEN 'application' THEN
    inverse_payload:=jsonb_build_object('application',after_state->>'application',
      'enabled',(before_state->>'enabled')::boolean,'registration_revision',(after_state->>'registration_revision')::bigint);
  WHEN 'activate' THEN
    SELECT id,digest INTO prepared_id,prepared_digest FROM central_preparedmanifest
      WHERE application_id=event.application_id AND manifest=before_state->'manifest'
      ORDER BY created_at DESC LIMIT 1;
    IF prepared_id IS NULL THEN RAISE EXCEPTION 'central_undo_unavailable' USING ERRCODE='22023'; END IF;
    inverse_payload:=jsonb_build_object('application',event.application_id,'prepared',prepared_id,'digest',prepared_digest,
      'enabled',(before_state->>'enabled')::boolean,'registration_revision',(after_state->>'registration_revision')::bigint);
  ELSE
    RAISE EXCEPTION 'central_undo_unavailable' USING ERRCODE='22023';
  END CASE;
  result:=central_apply(inverse_op,inverse_payload,rev);
  INSERT INTO central_audit(id,revision,actor_id,operation,application_id,details,occurred_at)
    VALUES(gen_random_uuid(),(result->>'revision')::bigint,actor,'undo',event.application_id,
      jsonb_build_object('undo_of',original_id,'operation',event.operation),clock_timestamp());
  RETURN result || jsonb_build_object('undo_of',original_id);
END $$;

REVOKE ALL ON FUNCTION public.central_history_state(text,jsonb,uuid) FROM PUBLIC, mw_beta_web;
REVOKE ALL ON FUNCTION public.central_apply(text,jsonb,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.central_apply(text,jsonb,bigint) TO mw_beta_web;
REVOKE ALL ON FUNCTION public.central_undo(uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.central_undo(uuid,bigint) TO mw_beta_web;
