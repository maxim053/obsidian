CREATE FUNCTION public.central_undo(original_id uuid, expected bigint) RETURNS jsonb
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
  IF NOT FOUND OR NOT (event.details ? 'before' AND event.details ? 'after') OR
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
REVOKE ALL ON FUNCTION public.central_undo(uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.central_undo(uuid,bigint) TO mw_beta_web;
