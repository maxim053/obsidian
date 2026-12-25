-- Присутствие пользователей и учёт времени v1.
-- Прямой доступ mw_beta_web к таблицам запрещён; все операции только через SECURITY DEFINER функции.

CREATE TABLE public.central_presencetab (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.account_security_accountsession(id),
  user_id uuid NOT NULL REFERENCES public.ownership_user(id),
  tab_id varchar(32) NOT NULL CHECK (tab_id ~ '^[a-f0-9]{32}$'),
  section varchar(24) NOT NULL CHECK (section IN ('desktop', 'app', 'admin', 'security', 'profile', 'notifications', 'other')),
  app_code varchar(24) NOT NULL DEFAULT '' CHECK (app_code ~ '^([a-z][a-z0-9-]{1,23})?$'),
  app_path varchar(200) NOT NULL DEFAULT '',
  visible boolean NOT NULL DEFAULT true,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_activity_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz NULL,
  UNIQUE (session_id, tab_id)
);

CREATE INDEX central_presencetab_user_hb_idx
  ON public.central_presencetab (user_id, last_heartbeat_at DESC);
CREATE INDEX central_presencetab_session_idx
  ON public.central_presencetab (session_id);

CREATE TABLE public.central_presencedaily (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.ownership_user(id),
  work_date date NOT NULL,
  scope_key varchar(32) NOT NULL CHECK (scope_key ~ '^(all|app:[a-z][a-z0-9-]{1,23}|sys:[a-z_]{1,20})$'),
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  last_counted_at timestamptz NOT NULL,
  last_active_counted_at timestamptz NULL,
  online_seconds integer NOT NULL DEFAULT 0 CHECK (online_seconds >= 0),
  active_seconds integer NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
  visits_count integer NOT NULL DEFAULT 1 CHECK (visits_count >= 1),
  UNIQUE (user_id, work_date, scope_key)
);

CREATE INDEX central_presencedaily_date_user_idx
  ON public.central_presencedaily (work_date DESC, user_id);

CREATE TABLE public.central_presencevisit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.ownership_user(id),
  started_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  last_activity_at timestamptz NULL,
  ended_at timestamptz NULL,
  end_reason varchar(16) NOT NULL DEFAULT '' CHECK (end_reason IN ('', 'leave', 'logout', 'timeout')),
  online_seconds integer NOT NULL DEFAULT 0 CHECK (online_seconds >= 0),
  active_seconds integer NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
  last_section varchar(24) NOT NULL DEFAULT 'desktop',
  last_app_code varchar(24) NOT NULL DEFAULT '',
  last_app_path varchar(200) NOT NULL DEFAULT '',
  apps_used jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX central_presencevisit_user_last_idx
  ON public.central_presencevisit (user_id, last_seen_at DESC);
CREATE INDEX central_presencevisit_started_idx
  ON public.central_presencevisit (started_at DESC);

REVOKE ALL ON TABLE public.central_presencetab, public.central_presencedaily, public.central_presencevisit FROM PUBLIC, mw_beta_web;
ALTER TABLE public.central_presencetab ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.central_presencetab FORCE ROW LEVEL SECURITY;
ALTER TABLE public.central_presencedaily ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.central_presencedaily FORCE ROW LEVEL SECURITY;
ALTER TABLE public.central_presencevisit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.central_presencevisit FORCE ROW LEVEL SECURITY;

CREATE POLICY central_presence_operator ON public.central_presencetab
  TO mw_beta_migrator USING (true) WITH CHECK (true);
CREATE POLICY central_presence_operator ON public.central_presencedaily
  TO mw_beta_migrator USING (true) WITH CHECK (true);
CREATE POLICY central_presence_operator ON public.central_presencevisit
  TO mw_beta_migrator USING (true) WITH CHECK (true);

CREATE TRIGGER central_presence_no_delete BEFORE DELETE ON public.central_presencetab
  FOR EACH ROW EXECUTE FUNCTION public.basework_no_delete();
CREATE TRIGGER central_presence_no_delete BEFORE DELETE ON public.central_presencedaily
  FOR EACH ROW EXECUTE FUNCTION public.basework_no_delete();
CREATE TRIGGER central_presence_no_delete BEFORE DELETE ON public.central_presencevisit
  FOR EACH ROW EXECUTE FUNCTION public.basework_no_delete();

-- На Этапе 1 просмотр присутствия разрешён только главному администратору под логином admin.
CREATE FUNCTION public.central_presence_viewer() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  c jsonb := mw_isolation.claims();
  actor uuid;
  sid uuid;
BEGIN
  IF c IS NULL OR c->>'kind' IS DISTINCT FROM 'control' THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE = '42501';
  END IF;
  actor := (c->>'user')::uuid;
  sid := (c->>'session')::uuid;
  IF actor IS NULL OR sid IS NULL OR central_live_session(sid) IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'central_session_invalid' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.ownership_user u
      JOIN public.basework_administrator b ON b.user_id = u.id
     WHERE u.id = actor
       AND u.username = 'admin'
       AND u.is_active
       AND u.archived_at IS NULL
       AND b.revoked_at IS NULL
       AND b.is_primary
  ) THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('actor', actor, 'scope', 'full');
END $$;

CREATE FUNCTION public.central_presence_ping(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  c jsonb := mw_isolation.claims();
  actor uuid;
  sid uuid;
  at_time timestamptz := clock_timestamp();
  work_day date;
  v_tab text;
  v_section text;
  v_app text;
  v_path text;
  v_visible boolean;
  v_is_act boolean;
  v_user_active boolean;
  v_scope text;
  d_all public.central_presencedaily;
  d_scope public.central_presencedaily;
  v_row public.central_presencevisit;
  v_gap integer := 0;
  v_act_gap integer := 0;
  v_add_online integer := 0;
  v_add_active integer := 0;
  v_scope_gap integer := 0;
  v_scope_act_gap integer := 0;
  v_scope_add_online integer := 0;
  v_scope_add_active integer := 0;
BEGIN
  IF c IS NULL OR c->>'kind' IS DISTINCT FROM 'control' THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE = '42501';
  END IF;
  actor := (c->>'user')::uuid;
  sid := (c->>'session')::uuid;
  IF actor IS NULL OR sid IS NULL OR central_live_session(sid) IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'central_session_invalid' USING ERRCODE = '42501';
  END IF;

  IF p IS NULL
     OR jsonb_typeof(p) <> 'object'
     OR NOT (p ?& ARRAY['tab', 'section', 'app', 'path', 'visible', 'activity'])
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p) k WHERE k NOT IN ('tab', 'section', 'app', 'path', 'visible', 'activity'))
     OR jsonb_typeof(p->'tab') <> 'string'
     OR jsonb_typeof(p->'section') <> 'string'
     OR jsonb_typeof(p->'app') <> 'string'
     OR jsonb_typeof(p->'path') <> 'string'
     OR jsonb_typeof(p->'visible') <> 'boolean'
     OR jsonb_typeof(p->'activity') <> 'boolean' THEN
    RAISE EXCEPTION 'central_invalid_presence' USING ERRCODE = '22023';
  END IF;

  v_tab := p->>'tab';
  v_section := p->>'section';
  v_app := p->>'app';
  v_path := p->>'path';
  v_visible := (p->>'visible')::boolean;
  v_is_act := (p->>'activity')::boolean;

  IF v_tab !~ '^[a-f0-9]{32}$'
     OR v_section NOT IN ('desktop', 'app', 'admin', 'security', 'profile', 'notifications', 'other')
     OR length(v_app) > 24
     OR v_app !~ '^([a-z][a-z0-9-]{1,23})?$'
     OR length(v_path) > 200 THEN
    RAISE EXCEPTION 'central_invalid_presence' USING ERRCODE = '22023';
  END IF;

  IF v_section = 'app' THEN
    IF v_app = '' OR v_app = 'basework' OR NOT EXISTS (
      SELECT 1 FROM public.central_application a WHERE a.id = v_app AND a.enabled
    ) THEN
      v_section := 'other';
      v_app := '';
    END IF;
  ELSE
    v_app := '';
  END IF;

  IF v_path !~ '^/[a-zA-Z0-9/_.-]{0,199}$' OR position('..' IN v_path) > 0 OR position('//' IN v_path) > 0 THEN
    v_path := '';
  END IF;

  work_day := (at_time AT TIME ZONE 'Europe/Moscow')::date;
  PERFORM pg_advisory_xact_lock(hashtextextended('central_presence:' || actor::text, 0));

  INSERT INTO public.central_presencetab (
    session_id, user_id, tab_id, section, app_code, app_path, visible,
    started_at, last_heartbeat_at, last_activity_at, closed_at
  )
  VALUES (
    sid, actor, v_tab, v_section, v_app, v_path, v_visible,
    at_time, at_time, at_time, NULL
  )
  ON CONFLICT (session_id, tab_id) DO UPDATE SET
    section = EXCLUDED.section,
    app_code = EXCLUDED.app_code,
    app_path = EXCLUDED.app_path,
    visible = EXCLUDED.visible,
    started_at = CASE
      WHEN central_presencetab.closed_at IS NOT NULL
        OR central_presencetab.last_heartbeat_at < at_time - interval '90 seconds'
      THEN at_time
      ELSE central_presencetab.started_at
    END,
    last_heartbeat_at = at_time,
    last_activity_at = CASE
      WHEN v_is_act
        OR central_presencetab.closed_at IS NOT NULL
        OR central_presencetab.last_heartbeat_at < at_time - interval '90 seconds'
      THEN at_time
      ELSE central_presencetab.last_activity_at
    END,
    closed_at = NULL;

  v_user_active := v_is_act OR EXISTS (
    SELECT 1
      FROM public.central_presencetab t
     WHERE t.user_id = actor
       AND t.closed_at IS NULL
       AND t.last_heartbeat_at > at_time - interval '75 seconds'
       AND t.last_activity_at > at_time - interval '180 seconds'
  );

  v_scope := CASE WHEN v_section = 'app' AND v_app <> '' THEN 'app:' || v_app ELSE 'sys:' || v_section END;

  SELECT * INTO d_all
    FROM public.central_presencedaily
   WHERE user_id = actor AND work_date = work_day AND scope_key = 'all'
     FOR UPDATE;

  IF d_all.id IS NULL THEN
    INSERT INTO public.central_presencedaily (
      user_id, work_date, scope_key, first_seen_at, last_seen_at,
      last_counted_at, last_active_counted_at, online_seconds, active_seconds, visits_count
    )
    VALUES (
      actor, work_day, 'all', at_time, at_time,
      at_time, CASE WHEN v_user_active THEN at_time ELSE NULL END, 0, 0, 1
    );
  ELSE
    v_gap := greatest(0, round(extract(epoch FROM (at_time - d_all.last_counted_at)))::integer);
    v_add_online := CASE WHEN v_gap BETWEEN 1 AND 90 THEN v_gap ELSE 0 END;
    IF v_user_active AND d_all.last_active_counted_at IS NOT NULL THEN
      v_act_gap := greatest(0, round(extract(epoch FROM (at_time - d_all.last_active_counted_at)))::integer);
      v_add_active := CASE WHEN v_act_gap BETWEEN 1 AND 90 THEN v_act_gap ELSE 0 END;
    END IF;
    UPDATE public.central_presencedaily
       SET last_seen_at = at_time,
           last_counted_at = at_time,
           last_active_counted_at = CASE WHEN v_user_active THEN at_time ELSE NULL END,
           online_seconds = online_seconds + v_add_online,
           active_seconds = active_seconds + v_add_active,
           visits_count = visits_count + CASE WHEN v_gap > 120 THEN 1 ELSE 0 END
     WHERE id = d_all.id;
  END IF;

  IF v_visible OR v_is_act THEN
    SELECT * INTO d_scope
      FROM public.central_presencedaily
     WHERE user_id = actor AND work_date = work_day AND scope_key = v_scope
       FOR UPDATE;

    IF d_scope.id IS NULL THEN
      INSERT INTO public.central_presencedaily (
        user_id, work_date, scope_key, first_seen_at, last_seen_at,
        last_counted_at, last_active_counted_at, online_seconds, active_seconds, visits_count
      )
      VALUES (
        actor, work_day, v_scope, at_time, at_time,
        at_time, CASE WHEN v_user_active THEN at_time ELSE NULL END, 0, 0, 1
      );
    ELSE
      v_scope_gap := greatest(0, round(extract(epoch FROM (at_time - d_scope.last_counted_at)))::integer);
      v_scope_add_online := CASE WHEN v_scope_gap BETWEEN 1 AND 90 THEN v_scope_gap ELSE 0 END;
      IF v_user_active AND d_scope.last_active_counted_at IS NOT NULL THEN
        v_scope_act_gap := greatest(0, round(extract(epoch FROM (at_time - d_scope.last_active_counted_at)))::integer);
        v_scope_add_active := CASE WHEN v_scope_act_gap BETWEEN 1 AND 90 THEN v_scope_act_gap ELSE 0 END;
      END IF;
      UPDATE public.central_presencedaily
         SET last_seen_at = at_time,
             last_counted_at = at_time,
             last_active_counted_at = CASE WHEN v_user_active THEN at_time ELSE NULL END,
             online_seconds = online_seconds + v_scope_add_online,
             active_seconds = active_seconds + v_scope_add_active,
             visits_count = visits_count + CASE WHEN v_scope_gap > 120 THEN 1 ELSE 0 END
       WHERE id = d_scope.id;
    END IF;
  END IF;

  SELECT * INTO v_row
    FROM public.central_presencevisit
   WHERE user_id = actor
   ORDER BY last_seen_at DESC
   LIMIT 1
     FOR UPDATE;

  IF v_row.id IS NULL OR v_row.end_reason = 'logout' OR v_row.last_seen_at < at_time - interval '120 seconds' THEN
    IF v_row.id IS NOT NULL AND v_row.ended_at IS NULL THEN
      UPDATE public.central_presencevisit
         SET ended_at = last_seen_at,
             end_reason = CASE WHEN end_reason = '' THEN 'timeout' ELSE end_reason END
       WHERE id = v_row.id;
    END IF;
    INSERT INTO public.central_presencevisit (
      user_id, started_at, last_seen_at, last_activity_at, ended_at, end_reason,
      online_seconds, active_seconds, last_section, last_app_code, last_app_path, apps_used
    )
    VALUES (
      actor, at_time, at_time, CASE WHEN v_is_act THEN at_time ELSE NULL END, NULL, '',
      0, 0, v_section, v_app, v_path, jsonb_build_array(v_scope)
    );
  ELSE
    UPDATE public.central_presencevisit
       SET last_seen_at = at_time,
           last_activity_at = CASE WHEN v_is_act THEN at_time ELSE coalesce(v_row.last_activity_at, at_time) END,
           ended_at = NULL,
           end_reason = '',
           online_seconds = online_seconds + v_add_online,
           active_seconds = active_seconds + v_add_active,
           last_section = CASE WHEN v_visible OR v_is_act THEN v_section ELSE last_section END,
           last_app_code = CASE WHEN v_visible OR v_is_act THEN v_app ELSE last_app_code END,
           last_app_path = CASE WHEN v_visible OR v_is_act THEN v_path ELSE last_app_path END,
           apps_used = CASE
             WHEN (v_visible OR v_is_act) AND NOT (apps_used ? v_scope)
             THEN apps_used || jsonb_build_array(v_scope)
             ELSE apps_used
           END
     WHERE id = v_row.id;
  END IF;

  RETURN jsonb_build_object('status', 'ok');
END $$;

CREATE FUNCTION public.central_presence_leave(p_tab text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  c jsonb := mw_isolation.claims();
  actor uuid;
  sid uuid;
  at_time timestamptz := clock_timestamp();
BEGIN
  IF c IS NULL OR c->>'kind' IS DISTINCT FROM 'control' THEN
    RAISE EXCEPTION 'central_denied' USING ERRCODE = '42501';
  END IF;
  actor := (c->>'user')::uuid;
  sid := (c->>'session')::uuid;
  IF actor IS NULL OR sid IS NULL OR central_live_session(sid) IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'central_session_invalid' USING ERRCODE = '42501';
  END IF;
  IF p_tab IS NULL OR (p_tab <> '' AND p_tab <> '*' AND p_tab !~ '^[a-f0-9]{32}$') THEN
    RAISE EXCEPTION 'central_invalid_presence' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('central_presence:' || actor::text, 0));

  IF p_tab = '*' THEN
    UPDATE public.central_presencetab
       SET closed_at = at_time
     WHERE user_id = actor AND closed_at IS NULL;
  ELSIF p_tab = '' THEN
    UPDATE public.central_presencetab
       SET closed_at = at_time
     WHERE session_id = sid AND user_id = actor AND closed_at IS NULL;
  ELSE
    UPDATE public.central_presencetab
       SET closed_at = at_time
     WHERE session_id = sid AND user_id = actor AND tab_id = p_tab AND closed_at IS NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.central_presencetab t
     WHERE t.user_id = actor
       AND t.closed_at IS NULL
       AND t.last_heartbeat_at > at_time - interval '75 seconds'
       AND central_live_session(t.session_id) = actor
  ) THEN
    UPDATE public.central_presencevisit v
       SET ended_at = at_time,
           end_reason = CASE WHEN p_tab IN ('', '*') THEN 'logout' ELSE 'leave' END
     WHERE v.id = (
       SELECT id
         FROM public.central_presencevisit
        WHERE user_id = actor AND ended_at IS NULL
        ORDER BY last_seen_at DESC
        LIMIT 1
     );
  END IF;

  RETURN jsonb_build_object('status', 'ok');
END $$;

CREATE FUNCTION public.central_presence_overview(p_date date DEFAULT NULL, p_days integer DEFAULT 1) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  at_time timestamptz := clock_timestamp();
  target_date date;
  span_days integer;
  start_date date;
  period_start_ts timestamptz;
  period_end_ts timestamptz;
  users_json jsonb;
  visits_json jsonb;
  summary_json jsonb;
BEGIN
  PERFORM public.central_presence_viewer();

  target_date := coalesce(p_date, (at_time AT TIME ZONE 'Europe/Moscow')::date);
  span_days := least(greatest(coalesce(p_days, 1), 1), 31);
  start_date := target_date - (span_days - 1);
  period_start_ts := (start_date::timestamp AT TIME ZONE 'Europe/Moscow');
  period_end_ts := ((target_date + 1)::timestamp AT TIME ZONE 'Europe/Moscow');

  WITH live_sessions AS (
    SELECT s.user_id, count(*)::integer AS cnt
      FROM public.account_security_accountsession s
     WHERE s.revoked_at IS NULL
       AND s.expires_at > at_time
       AND central_live_session(s.id) = s.user_id
     GROUP BY s.user_id
  ),
  live_tabs AS (
    SELECT
      t.user_id,
      left(t.tab_id, 8) AS short_tab_id,
      t.section,
      t.app_code,
      coalesce(a.manifest->>'title', '') AS app_title,
      t.app_path,
      t.visible,
      t.started_at,
      t.last_heartbeat_at,
      t.last_activity_at
    FROM public.central_presencetab t
    LEFT JOIN public.central_application a ON a.id = t.app_code
    WHERE t.closed_at IS NULL
      AND t.last_heartbeat_at > at_time - interval '75 seconds'
      AND central_live_session(t.session_id) = t.user_id
  ),
  tabs_agg AS (
    SELECT
      lt.user_id,
      jsonb_agg(
        jsonb_build_object(
          'tab_id', lt.short_tab_id,
          'section', lt.section,
          'app_code', lt.app_code,
          'app_title', lt.app_title,
          'app_path', lt.app_path,
          'visible', lt.visible,
          'started_at', lt.started_at,
          'last_heartbeat_at', lt.last_heartbeat_at,
          'last_activity_at', lt.last_activity_at
        )
        ORDER BY lt.visible DESC, lt.last_activity_at DESC, lt.last_heartbeat_at DESC
      ) AS tabs,
      max(lt.last_heartbeat_at) AS max_hb,
      max(lt.last_activity_at) AS max_act
    FROM live_tabs lt
    GROUP BY lt.user_id
  ),
  daily_all AS (
    SELECT
      d.user_id,
      coalesce(sum(d.online_seconds), 0)::integer AS online_seconds,
      coalesce(sum(d.active_seconds), 0)::integer AS active_seconds,
      coalesce(sum(d.visits_count), 0)::integer AS visits_count,
      min(d.first_seen_at) AS first_seen_at,
      max(d.last_seen_at) AS last_seen_at
    FROM public.central_presencedaily d
    WHERE d.work_date BETWEEN start_date AND target_date
      AND d.scope_key = 'all'
    GROUP BY d.user_id
  ),
  daily_scopes AS (
    SELECT
      d.user_id,
      d.scope_key,
      sum(d.online_seconds)::integer AS online_seconds,
      sum(d.active_seconds)::integer AS active_seconds,
      CASE
        WHEN d.scope_key LIKE 'app:%' THEN coalesce(a.manifest->>'title', split_part(d.scope_key, ':', 2))
        WHEN d.scope_key = 'sys:desktop' THEN 'Рабочий стол'
        WHEN d.scope_key = 'sys:admin' THEN 'Администрирование'
        WHEN d.scope_key = 'sys:security' THEN 'Пароль, MFA и сессии'
        WHEN d.scope_key = 'sys:profile' THEN 'Профиль'
        WHEN d.scope_key = 'sys:notifications' THEN 'Уведомления'
        ELSE 'Другой раздел'
      END AS title
    FROM public.central_presencedaily d
    LEFT JOIN public.central_application a
      ON d.scope_key LIKE 'app:%' AND a.id = split_part(d.scope_key, ':', 2)
    WHERE d.work_date BETWEEN start_date AND target_date
      AND d.scope_key <> 'all'
    GROUP BY d.user_id, d.scope_key, a.manifest
  ),
  scopes_agg AS (
    SELECT
      ds.user_id,
      jsonb_agg(
        jsonb_build_object(
          'scope_key', ds.scope_key,
          'title', ds.title,
          'online_seconds', ds.online_seconds,
          'active_seconds', ds.active_seconds
        )
        ORDER BY ds.online_seconds DESC, ds.active_seconds DESC, ds.scope_key
      ) AS by_scope
    FROM daily_scopes ds
    GROUP BY ds.user_id
  ),
  last_session AS (
    SELECT user_id, max(last_seen) AS max_seen
      FROM public.account_security_accountsession
     GROUP BY user_id
  ),
  last_visit AS (
    SELECT DISTINCT ON (v.user_id)
      v.user_id,
      v.started_at,
      v.last_seen_at,
      v.last_activity_at,
      v.ended_at,
      v.online_seconds
    FROM public.central_presencevisit v
    ORDER BY v.user_id, v.last_seen_at DESC
  ),
  assembled AS (
    SELECT
      u.id,
      p.display_name AS name,
      u.username,
      u.is_active AS active,
      (u.password LIKE '!%') AS invited,
      coalesce(b.is_primary, false) AS is_primary,
      (b.user_id IS NOT NULL) AS is_admin,
      coalesce(ls.cnt, 0) AS live_sessions,
      coalesce(ta.tabs, '[]'::jsonb) AS tabs,
      CASE
        WHEN NOT u.is_active THEN 'blocked'
        WHEN u.password LIKE '!%' THEN 'invited'
        WHEN ta.max_hb IS NOT NULL AND ta.max_act > at_time - interval '180 seconds' THEN 'online'
        WHEN ta.max_hb IS NOT NULL THEN 'idle'
        WHEN coalesce(ls.cnt, 0) > 0 THEN 'session_only'
        ELSE 'offline'
      END AS status,
      CASE
        WHEN u.is_active AND u.password NOT LIKE '!%' AND ta.max_hb IS NOT NULL AND ta.max_act <= at_time - interval '180 seconds'
        THEN greatest(0, round(extract(epoch FROM (at_time - ta.max_act)))::integer)
        ELSE 0
      END AS idle_seconds,
      greatest(ta.max_hb, lse.max_seen, lv.last_seen_at, u.last_login) AS last_seen_at,
      greatest(ta.max_act, lse.max_seen, lv.last_activity_at, u.last_login) AS last_activity_at,
      u.last_login,
      CASE
        WHEN ta.max_hb IS NOT NULL AND lv.ended_at IS NULL AND lv.last_seen_at > at_time - interval '120 seconds'
        THEN lv.started_at
        ELSE NULL
      END AS current_visit_started_at,
      CASE
        WHEN ta.max_hb IS NOT NULL AND lv.ended_at IS NULL AND lv.last_seen_at > at_time - interval '120 seconds'
        THEN lv.online_seconds
        ELSE 0
      END AS current_online_seconds,
      jsonb_build_object(
        'online_seconds', coalesce(da.online_seconds, 0),
        'active_seconds', coalesce(da.active_seconds, 0),
        'visits_count', coalesce(da.visits_count, 0),
        'first_seen_at', da.first_seen_at,
        'last_seen_at', da.last_seen_at,
        'by_scope', coalesce(sa.by_scope, '[]'::jsonb)
      ) AS period
    FROM public.central_profile p
    JOIN public.ownership_user u ON u.id = p.user_id
    LEFT JOIN public.basework_administrator b ON b.user_id = u.id AND b.revoked_at IS NULL
    LEFT JOIN live_sessions ls ON ls.user_id = u.id
    LEFT JOIN tabs_agg ta ON ta.user_id = u.id
    LEFT JOIN daily_all da ON da.user_id = u.id
    LEFT JOIN scopes_agg sa ON sa.user_id = u.id
    LEFT JOIN last_session lse ON lse.user_id = u.id
    LEFT JOIN last_visit lv ON lv.user_id = u.id
    WHERE u.archived_at IS NULL
  )
  SELECT
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', a.id,
          'name', a.name,
          'username', a.username,
          'active', a.active,
          'invited', a.invited,
          'is_admin', a.is_admin,
          'is_primary', a.is_primary,
          'status', a.status,
          'idle_seconds', a.idle_seconds,
          'live_sessions', a.live_sessions,
          'tabs', a.tabs,
          'last_seen_at', a.last_seen_at,
          'last_activity_at', a.last_activity_at,
          'last_login', a.last_login,
          'current_visit_started_at', a.current_visit_started_at,
          'current_online_seconds', a.current_online_seconds,
          'period', a.period
        )
        ORDER BY
          CASE a.status
            WHEN 'online' THEN 1
            WHEN 'idle' THEN 2
            WHEN 'session_only' THEN 3
            WHEN 'offline' THEN 4
            WHEN 'invited' THEN 5
            ELSE 6
          END,
          a.name,
          a.username
      ),
      '[]'::jsonb
    ),
    jsonb_build_object(
      'online_count', count(*) FILTER (WHERE a.status = 'online'),
      'idle_count', count(*) FILTER (WHERE a.status = 'idle'),
      'session_only_count', count(*) FILTER (WHERE a.status = 'session_only'),
      'offline_count', count(*) FILTER (WHERE a.status = 'offline'),
      'invited_count', count(*) FILTER (WHERE a.status = 'invited'),
      'blocked_count', count(*) FILTER (WHERE a.status = 'blocked'),
      'total_users', count(*),
      'period_online_seconds', coalesce(sum((a.period->>'online_seconds')::integer), 0),
      'period_active_seconds', coalesce(sum((a.period->>'active_seconds')::integer), 0)
    )
  INTO users_json, summary_json
  FROM assembled a;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', row.id,
        'user_id', row.user_id,
        'name', row.name,
        'username', row.username,
        'started_at', row.started_at,
        'last_seen_at', row.last_seen_at,
        'ended_at', row.ended_at,
        'is_live', row.is_live,
        'end_reason', row.end_reason,
        'online_seconds', row.online_seconds,
        'active_seconds', row.active_seconds,
        'last_section', row.last_section,
        'last_app_code', row.last_app_code,
        'last_app_title', row.last_app_title,
        'last_app_path', row.last_app_path,
        'apps_used', row.apps_used
      )
      ORDER BY row.started_at DESC, row.id DESC
    ),
    '[]'::jsonb
  )
  INTO visits_json
  FROM (
    SELECT
      v.id,
      v.user_id,
      p.display_name AS name,
      u.username,
      v.started_at,
      v.last_seen_at,
      v.ended_at,
      (
        v.ended_at IS NULL
        AND v.last_seen_at > at_time - interval '90 seconds'
        AND EXISTS (
          SELECT 1
            FROM public.central_presencetab t
           WHERE t.user_id = v.user_id
             AND t.closed_at IS NULL
             AND t.last_heartbeat_at > at_time - interval '75 seconds'
             AND central_live_session(t.session_id) = v.user_id
        )
      ) AS is_live,
      v.end_reason,
      v.online_seconds,
      v.active_seconds,
      v.last_section,
      v.last_app_code,
      coalesce(ca.manifest->>'title', '') AS last_app_title,
      v.last_app_path,
      v.apps_used
    FROM public.central_presencevisit v
    JOIN public.central_profile p ON p.user_id = v.user_id
    JOIN public.ownership_user u ON u.id = v.user_id
    LEFT JOIN public.central_application ca ON ca.id = v.last_app_code
    WHERE u.archived_at IS NULL
      AND v.last_seen_at >= period_start_ts
      AND v.started_at < period_end_ts
    ORDER BY v.started_at DESC, v.id DESC
    LIMIT 100
  ) row;

  RETURN jsonb_build_object(
    'server_time', at_time,
    'target_date', target_date,
    'start_date', start_date,
    'days', span_days,
    'summary', summary_json,
    'users', users_json,
    'visits', visits_json
  );
END $$;

REVOKE ALL ON FUNCTION
  public.central_presence_viewer(),
  public.central_presence_ping(jsonb),
  public.central_presence_leave(text),
  public.central_presence_overview(date, integer)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  public.central_presence_ping(jsonb),
  public.central_presence_leave(text),
  public.central_presence_overview(date, integer)
TO mw_beta_web;
