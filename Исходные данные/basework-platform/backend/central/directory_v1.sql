-- Справочник активных пользователей приложения с правом open.
-- Доступно только по действующему сервисному ключу приложения через central_service().

CREATE OR REPLACE FUNCTION public.central_directory() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  app text := public.central_service();
  v_manifest jsonb;
  v_has_call boolean;
  users_json jsonb;
BEGIN
  SELECT a.manifest INTO v_manifest
    FROM public.central_application a
   WHERE a.id = app AND a.enabled;

  IF v_manifest IS NULL THEN
    RAISE EXCEPTION 'central_service_denied' USING ERRCODE = '42501';
  END IF;

  v_has_call := coalesce(v_manifest->'actions' ? 'office.call', false);

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', u.id,
        'username', u.username,
        'name', p.display_name,
        'can_call', CASE
          WHEN v_has_call THEN coalesce((public.central_decision(u.id, app, 'office.call')->>'allowed')::boolean, false)
          ELSE false
        END
      )
      ORDER BY p.display_name, u.username
    ),
    '[]'::jsonb
  )
  INTO users_json
  FROM public.central_profile p
  JOIN public.ownership_user u ON u.id = p.user_id
  WHERE u.is_active
    AND u.archived_at IS NULL
    AND u.password NOT LIKE '!%'
    AND coalesce((public.central_decision(u.id, app, 'open')->>'allowed')::boolean, false);

  RETURN jsonb_build_object(
    'v', 1,
    'aud', app,
    'users', users_json
  );
END $$;

REVOKE ALL ON FUNCTION public.central_directory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.central_directory() TO mw_beta_web;
