-- Подписанный SQL остаётся обязательным; все операции ограничены конкретными функциями.
CREATE OR REPLACE FUNCTION public.central_has(who uuid, app text, act text, rt text DEFAULT '', rid text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb; sources jsonb; manifest jsonb;
BEGIN
  SELECT a.manifest INTO manifest FROM central_application a WHERE a.id=app AND a.enabled;
  IF manifest IS NULL THEN RETURN jsonb_build_object('allowed',false,'reason_code','application_disabled','sources','[]'::jsonb); END IF;
  IF NOT (manifest->'actions' ? act) THEN RETURN jsonb_build_object('allowed',false,'reason_code','unknown_action','sources','[]'::jsonb); END IF;
  IF NOT EXISTS(SELECT 1 FROM ownership_user WHERE id=who AND is_active AND archived_at IS NULL) THEN
    RETURN jsonb_build_object('allowed',false,'reason_code','account_blocked','sources','[]'::jsonb);
  END IF;
  IF app<>'basework' THEN
    SELECT jsonb_agg(jsonb_build_object('kind','platform_admin','id',b.id,
      'role',CASE WHEN b.is_primary THEN 'Главный администратор' ELSE 'Администратор' END)) INTO sources
      FROM basework_administrator b WHERE b.user_id=who AND b.revoked_at IS NULL;
    IF sources IS NOT NULL THEN
      RETURN jsonb_build_object('allowed',true,'reason_code','allowed','sources',sources);
    END IF;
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

CREATE OR REPLACE FUNCTION public.central_remaining_admin() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM basework_administrator b JOIN ownership_user u ON u.id=b.user_id
    JOIN account_security_accountsecurity st ON st.user_id=u.id
    WHERE b.revoked_at IS NULL AND b.is_primary AND u.is_active AND u.archived_at IS NULL
      AND u.password NOT LIKE '!%' AND NOT st.recovery_required
      AND EXISTS(SELECT 1 FROM account_security_authenticator a WHERE a.user_id=u.id AND a.confirmed AND a.revoked_at IS NULL)
      AND (central_decision(u.id,'basework','users.manage')->>'allowed')::boolean
      AND (central_decision(u.id,'basework','permissions.assign')->>'allowed')::boolean
      AND (central_decision(u.id,'basework','application_admins.manage')->>'allowed')::boolean) THEN
    RAISE EXCEPTION 'central_last_administrator' USING ERRCODE='23514';
  END IF;
END $$;

CREATE FUNCTION public.central_history_state(op text, p jsonb, identifier uuid) RETURNS jsonb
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
