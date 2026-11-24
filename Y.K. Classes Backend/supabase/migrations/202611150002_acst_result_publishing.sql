-- Y.K. Classes ACST Results: session-linked admin publishing and secure public lookup.
-- Uses the existing private.acst_results table and scholarship-award triggers.

BEGIN;

ALTER TABLE private.acst_results
  ADD COLUMN IF NOT EXISTS session_id uuid;


-- Add the new result-published notification kind without disturbing existing
-- outbox rows. Existing project code uses exam_schedule and registration_confirmation.
DO $do$
DECLARE
  v_constraint record;
BEGIN
  IF EXISTS (
    SELECT 1 FROM private.acst_notification_outbox
    WHERE notification_kind NOT IN ('exam_schedule', 'registration_confirmation', 'result_published')
  ) THEN
    RAISE EXCEPTION 'The ACST notification outbox contains an unrecognised notification kind; review it before enabling result notifications.';
  END IF;

  FOR v_constraint IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'private.acst_notification_outbox'::regclass
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%notification_kind%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE private.acst_notification_outbox DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;

  ALTER TABLE private.acst_notification_outbox
    ADD CONSTRAINT acst_notification_outbox_notification_kind_check
    CHECK (notification_kind IN ('exam_schedule', 'registration_confirmation', 'result_published')) NOT VALID;
END;
$do$;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'private.acst_results'::regclass
      AND conname = 'acst_results_session_id_fk'
  ) THEN
    ALTER TABLE private.acst_results
      ADD CONSTRAINT acst_results_session_id_fk
      FOREIGN KEY (session_id)
      REFERENCES private.acst_exam_sessions(id)
      ON DELETE RESTRICT;
  END IF;
END;
$do$;

CREATE INDEX IF NOT EXISTS acst_results_session_published_idx
  ON private.acst_results(session_id, published_at DESC);

-- Completed sessions with archived seat assignments are the eligible result phases.
CREATE OR REPLACE FUNCTION public.admin_list_acst_result_sessions(p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_sessions jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id', s.id,
    'sessionName', s.session_name,
    'examDate', s.exam_date,
    'completedAt', s.completed_at,
    'assignedCount', (SELECT pg_catalog.count(*)::integer FROM private.acst_exam_seat_assignment_history h WHERE h.session_id = s.id),
    'publishedResultCount', (SELECT pg_catalog.count(*)::integer FROM private.acst_results r WHERE r.session_id = s.id AND r.published_at IS NOT NULL)
  ) ORDER BY s.exam_date DESC, s.completed_at DESC), '[]'::jsonb)
  INTO v_sessions
  FROM private.acst_exam_sessions s
  WHERE s.is_completed IS TRUE
    AND EXISTS (
      SELECT 1 FROM private.acst_exam_seat_assignment_history h
      WHERE h.session_id = s.id
    );

  RETURN pg_catalog.jsonb_build_object('sessions', v_sessions);
END;
$function$;

-- List only students who were assigned a seat in the selected completed session.
CREATE OR REPLACE FUNCTION public.admin_get_acst_result_applicants(
  p_actor_id uuid,
  p_session_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_rows jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM private.acst_exam_sessions s
    WHERE s.id = p_session_id AND s.is_completed IS TRUE
  ) THEN
    RAISE EXCEPTION 'Select a completed ACST session before entering results.';
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'applicationId', a.id,
    'applicationNumber', a.application_number,
    'fullName', d.full_name,
    'classCode', a.class_code,
    'className', cl.class_name,
    'courseId', a.course_id,
    'courseName', c.course_name,
    'testStatus', a.test_status,
    'marksObtained', r.marks_obtained,
    'totalMarks', r.total_marks,
    'percentage', r.percentage,
    'isPublished', r.published_at IS NOT NULL,
    'publishedAt', r.published_at
  ) ORDER BY cl.sort_order, c.course_name, d.full_name), '[]'::jsonb)
  INTO v_rows
  FROM private.acst_exam_seat_assignment_history h
  JOIN private.acst_applications a ON a.id = h.application_id
  JOIN private.acst_applicant_details d ON d.application_id = a.id
  LEFT JOIN public.classes cl ON cl.class_code = a.class_code
  LEFT JOIN public.courses c ON c.id = a.course_id
  LEFT JOIN private.acst_results r ON r.application_id = a.id AND r.session_id = p_session_id
  WHERE h.session_id = p_session_id;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'sessionId', p_session_id,
    'applicants', v_rows
  );
END;
$function$;

-- Saving marks records the student's appearance and keeps the existing
-- scholarship trigger responsible for computing the award from the active slab.
CREATE OR REPLACE FUNCTION public.admin_save_acst_session_results(
  p_actor_id uuid,
  p_session_id uuid,
  p_class_code text,
  p_course_id uuid,
  p_results jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_item record;
  v_count integer;
  v_distinct_count integer;
  v_valid_count integer;
  v_saved_count integer := 0;
  v_result_id uuid;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM private.acst_exam_sessions s
    WHERE s.id = p_session_id AND s.is_completed IS TRUE
  ) THEN
    RAISE EXCEPTION 'Results can only be entered after the selected ACST session is complete.';
  END IF;

  IF p_class_code IS NULL OR p_course_id IS NULL
     OR p_results IS NULL OR pg_catalog.jsonb_typeof(p_results) <> 'array'
     OR pg_catalog.jsonb_array_length(p_results) = 0 THEN
    RAISE EXCEPTION 'Select a class and course, then enter at least one result.';
  END IF;

  SELECT pg_catalog.count(*)::integer,
         pg_catalog.count(DISTINCT x.application_id)::integer
    INTO v_count, v_distinct_count
  FROM pg_catalog.jsonb_to_recordset(p_results)
       AS x(application_id uuid, marks_obtained numeric, total_marks numeric);

  IF v_count <> v_distinct_count THEN
    RAISE EXCEPTION 'A student appears more than once in this result submission.';
  END IF;

  SELECT pg_catalog.count(*)::integer
    INTO v_valid_count
  FROM pg_catalog.jsonb_to_recordset(p_results)
       AS x(application_id uuid, marks_obtained numeric, total_marks numeric)
  JOIN private.acst_exam_seat_assignment_history h
    ON h.application_id = x.application_id AND h.session_id = p_session_id
  JOIN private.acst_applications a
    ON a.id = x.application_id
   AND a.class_code = p_class_code
   AND a.course_id = p_course_id
  WHERE x.marks_obtained IS NOT NULL
    AND x.total_marks IS NOT NULL
    AND x.total_marks > 0
    AND x.marks_obtained >= 0
    AND x.marks_obtained <= x.total_marks;

  IF v_valid_count <> v_count THEN
    RAISE EXCEPTION 'One or more students do not belong to this session/class/course or have invalid marks.';
  END IF;

  FOR v_item IN
    SELECT *
    FROM pg_catalog.jsonb_to_recordset(p_results)
      AS x(application_id uuid, marks_obtained numeric, total_marks numeric)
  LOOP
    UPDATE private.acst_applications
       SET test_status = 'appeared', updated_at = pg_catalog.now()
     WHERE id = v_item.application_id
       AND test_status IN ('scheduled', 'appeared');

    IF NOT FOUND THEN
      RAISE EXCEPTION 'A selected student is not in a scheduled/appeared state. Review attendance before saving marks.';
    END IF;

    INSERT INTO private.acst_results (
      application_id, session_id, marks_obtained, total_marks, entered_by
    ) VALUES (
      v_item.application_id, p_session_id, v_item.marks_obtained, v_item.total_marks, p_actor_id
    )
    ON CONFLICT (application_id) DO UPDATE
      SET session_id = EXCLUDED.session_id,
          marks_obtained = EXCLUDED.marks_obtained,
          total_marks = EXCLUDED.total_marks,
          entered_by = EXCLUDED.entered_by,
          updated_at = pg_catalog.now()
      WHERE acst_results.published_at IS NULL
    RETURNING id INTO v_result_id;

    IF v_result_id IS NULL THEN
      RAISE EXCEPTION 'A published result is locked and cannot be overwritten.';
    END IF;

    v_result_id := NULL;
    v_saved_count := v_saved_count + 1;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'savedCount', v_saved_count,
    'message', 'ACST result drafts saved. Publish this class/course group when ready.'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_publish_acst_session_results(
  p_actor_id uuid,
  p_session_id uuid,
  p_class_code text,
  p_course_id uuid,
  p_public_site_url text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_base_url text := pg_catalog.rtrim(coalesce(p_public_site_url, ''), '/');
  v_publish_time timestamptz := pg_catalog.clock_timestamp();
  v_published_count integer := 0;
  v_queued_count integer := 0;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  IF v_base_url = '' THEN
    RAISE EXCEPTION 'Set PUBLIC_SITE_URL in the backend environment before publishing results.';
  END IF;

  UPDATE private.acst_results r
     SET published_by = p_actor_id,
         published_at = v_publish_time,
         updated_at = v_publish_time
    FROM private.acst_applications a
   WHERE a.id = r.application_id
     AND r.session_id = p_session_id
     AND a.class_code = p_class_code
     AND a.course_id = p_course_id
     AND r.published_at IS NULL;

  GET DIAGNOSTICS v_published_count = ROW_COUNT;

  IF v_published_count = 0 THEN
    RAISE EXCEPTION 'There are no saved unpublished results for this class/course group.';
  END IF;

  WITH result_rows AS (
    SELECT
      r.application_id,
      r.id AS result_id,
      a.application_number,
      a.class_code,
      cl.class_name,
      c.course_name,
      d.full_name,
      d.email,
      d.phone,
      d.guardian_email,
      d.guardian_phone,
      h.original_assignment_id AS seat_assignment_id,
      s.id AS session_id,
      s.session_name,
      s.exam_date,
      v_base_url || '/acst-results/' || s.id::text AS result_url
    FROM private.acst_results r
    JOIN private.acst_applications a ON a.id = r.application_id
    JOIN private.acst_applicant_details d ON d.application_id = a.id
    JOIN private.acst_exam_sessions s ON s.id = r.session_id
    JOIN private.acst_exam_seat_assignment_history h ON h.session_id = s.id AND h.application_id = a.id
    LEFT JOIN public.classes cl ON cl.class_code = a.class_code
    LEFT JOIN public.courses c ON c.id = a.course_id
    WHERE r.session_id = p_session_id
      AND r.published_at = v_publish_time
      AND a.class_code = p_class_code
      AND a.course_id = p_course_id
  ), recipient_candidates AS (
    SELECT rr.*, 'email'::text AS channel, rr.email AS recipient, 'applicant'::text AS recipient_role FROM result_rows rr
    UNION ALL SELECT rr.*, 'email', rr.guardian_email, 'guardian' FROM result_rows rr
    UNION ALL SELECT rr.*, 'sms', rr.phone, 'applicant' FROM result_rows rr
    UNION ALL SELECT rr.*, 'sms', rr.guardian_phone, 'guardian' FROM result_rows rr
    UNION ALL SELECT rr.*, 'whatsapp', rr.phone, 'applicant' FROM result_rows rr
    UNION ALL SELECT rr.*, 'whatsapp', rr.guardian_phone, 'guardian' FROM result_rows rr
  ), normalized AS (
    SELECT rc.*,
      CASE WHEN rc.channel = 'email' THEN pg_catalog.lower(pg_catalog.btrim(rc.recipient))
      ELSE CASE
        WHEN pg_catalog.length(pg_catalog.regexp_replace(pg_catalog.btrim(rc.recipient), '[^0-9]', '', 'g')) = 12
          AND pg_catalog.left(pg_catalog.regexp_replace(pg_catalog.btrim(rc.recipient), '[^0-9]', '', 'g'), 2) = '91'
          THEN pg_catalog.right(pg_catalog.regexp_replace(pg_catalog.btrim(rc.recipient), '[^0-9]', '', 'g'), 10)
        WHEN pg_catalog.length(pg_catalog.regexp_replace(pg_catalog.btrim(rc.recipient), '[^0-9]', '', 'g')) = 11
          AND pg_catalog.left(pg_catalog.regexp_replace(pg_catalog.btrim(rc.recipient), '[^0-9]', '', 'g'), 1) = '0'
          THEN pg_catalog.right(pg_catalog.regexp_replace(pg_catalog.btrim(rc.recipient), '[^0-9]', '', 'g'), 10)
        ELSE pg_catalog.regexp_replace(pg_catalog.btrim(rc.recipient), '[^0-9]', '', 'g')
      END END AS normalized_recipient
    FROM recipient_candidates rc
    WHERE rc.recipient IS NOT NULL AND pg_catalog.btrim(rc.recipient) <> ''
  ), deduplicated AS (
    SELECT
      application_id, session_id, seat_assignment_id, result_id, result_url, channel, normalized_recipient,
      (pg_catalog.array_agg(pg_catalog.btrim(recipient) ORDER BY CASE recipient_role WHEN 'applicant' THEN 0 ELSE 1 END))[1] AS recipient,
      pg_catalog.array_agg(DISTINCT recipient_role) AS recipient_roles,
      pg_catalog.max(application_number) AS application_number,
      pg_catalog.max(full_name) AS full_name,
      pg_catalog.max(class_code) AS class_code,
      pg_catalog.max(class_name) AS class_name,
      pg_catalog.max(course_name) AS course_name,
      pg_catalog.max(session_name) AS session_name,
      pg_catalog.max(exam_date::text) AS exam_date
    FROM normalized
    WHERE normalized_recipient <> ''
    GROUP BY application_id, session_id, seat_assignment_id, result_id, result_url, channel, normalized_recipient
  )
  INSERT INTO private.acst_notification_outbox (
    application_id, session_id, seat_assignment_id, notification_kind,
    channel, recipient, payload, idempotency_key
  )
  SELECT
    d.application_id,
    d.session_id,
    d.seat_assignment_id,
    'result_published',
    d.channel,
    d.recipient,
    pg_catalog.jsonb_build_object(
      'templateKey', 'acst_result_published',
      'notificationKind', 'result_published',
      'recipientRoles', pg_catalog.to_jsonb(d.recipient_roles),
      'student', pg_catalog.jsonb_build_object(
        'applicationNumber', d.application_number,
        'fullName', d.full_name,
        'className', d.class_name,
        'classCode', d.class_code,
        'courseName', d.course_name
      ),
      'session', pg_catalog.jsonb_build_object(
        'id', d.session_id,
        'sessionName', d.session_name,
        'examDate', d.exam_date
      ),
      'resultUrl', d.result_url
    ),
    pg_catalog.format('acst-result:%s:%s:%s:%s', d.result_id, d.channel, d.normalized_recipient, 'v1')
  FROM deduplicated d
  ON CONFLICT (idempotency_key) DO NOTHING;

  GET DIAGNOSTICS v_queued_count = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'publishedCount', v_published_count,
    'notificationsQueued', v_queued_count,
    'resultUrl', v_base_url || '/acst-results/' || p_session_id::text,
    'message', 'ACST results published and notification jobs queued.'
  );
END;
$function$;

-- Publicly list only sessions with at least one published result. No student data is returned.
CREATE OR REPLACE FUNCTION public.get_public_acst_result_sessions()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH all_sessions AS (
    SELECT
      s.id,
      s.session_name,
      s.exam_date,
      pg_catalog.row_number() OVER (ORDER BY s.exam_date, s.created_at)::integer AS phase_number
    FROM private.acst_exam_sessions s
    WHERE s.status = 'published' OR s.is_completed IS TRUE
  )
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id', s.id,
    'sessionName', s.session_name,
    'examDate', s.exam_date,
    'phaseNumber', s.phase_number
  ) ORDER BY s.exam_date ASC), '[]'::jsonb)
  FROM all_sessions s
  WHERE EXISTS (
    SELECT 1 FROM private.acst_results r
    WHERE r.session_id = s.id AND r.published_at IS NOT NULL
  );
$function$;

-- Application number + DOB are always checked before phase mismatch is disclosed.
CREATE OR REPLACE FUNCTION public.get_public_acst_result(
  p_session_id uuid,
  p_application_number text,
  p_date_of_birth date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_application_id uuid;
  v_result record;
BEGIN
  IF p_session_id IS NULL OR p_date_of_birth IS NULL
     OR nullif(pg_catalog.btrim(coalesce(p_application_number, '')), '') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT a.id INTO v_application_id
  FROM private.acst_applications a
  JOIN private.acst_applicant_details d ON d.application_id = a.id
  WHERE pg_catalog.upper(a.application_number) = pg_catalog.upper(pg_catalog.btrim(p_application_number))
    AND d.date_of_birth = p_date_of_birth
  LIMIT 1;

  IF v_application_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT
    r.session_id,
    r.marks_obtained,
    r.total_marks,
    r.percentage,
    r.published_at,
    a.application_number,
    d.full_name,
    a.class_code,
    cl.class_name,
    c.course_name,
    s.session_name,
    s.exam_date,
    sa.discount_percentage AS scholarship_discount_percentage,
    sa.score_percentage AS scholarship_score_percentage
  INTO v_result
  FROM private.acst_results r
  JOIN private.acst_applications a ON a.id = r.application_id
  JOIN private.acst_applicant_details d ON d.application_id = a.id
  JOIN private.acst_exam_sessions s ON s.id = r.session_id
  LEFT JOIN public.classes cl ON cl.class_code = a.class_code
  LEFT JOIN public.courses c ON c.id = a.course_id
  LEFT JOIN private.scholarship_awards sa ON sa.acst_result_id = r.id
  WHERE r.application_id = v_application_id
    AND r.published_at IS NOT NULL;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unavailable');
  END IF;

  IF v_result.session_id <> p_session_id THEN
    RETURN pg_catalog.jsonb_build_object('status', 'wrong_phase');
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'found',
    'result', pg_catalog.jsonb_build_object(
      'applicationNumber', v_result.application_number,
      'fullName', v_result.full_name,
      'className', v_result.class_name,
      'courseName', v_result.course_name,
      'sessionName', v_result.session_name,
      'examDate', v_result.exam_date,
      'marksObtained', v_result.marks_obtained,
      'totalMarks', v_result.total_marks,
      'percentage', v_result.percentage,
      'scholarshipDiscountPercentage', v_result.scholarship_discount_percentage
    )
  );
END;
$function$;

-- Expand the existing email worker to process result-published email messages.
CREATE OR REPLACE FUNCTION public.service_claim_acst_email_notifications(p_limit integer DEFAULT 10)
RETURNS TABLE (
  id uuid,
  application_id uuid,
  session_id uuid,
  seat_assignment_id uuid,
  notification_kind text,
  recipient text,
  payload jsonb,
  attempt_count integer
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
  WITH candidates AS (
    SELECT o.id
    FROM private.acst_notification_outbox o
    WHERE o.channel = 'email'
      AND o.notification_kind IN ('exam_schedule', 'registration_confirmation', 'result_published')
      AND o.attempt_count < 5
      AND (o.delivery_status = 'pending' OR (o.delivery_status = 'sending' AND o.updated_at < now() - interval '15 minutes'))
    ORDER BY o.created_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 50))
    FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE private.acst_notification_outbox o
       SET delivery_status = 'sending', attempt_count = o.attempt_count + 1,
           last_error = NULL, updated_at = now()
      FROM candidates c
     WHERE o.id = c.id
    RETURNING o.id, o.application_id, o.session_id, o.seat_assignment_id,
              o.notification_kind, o.recipient, o.payload, o.attempt_count
  )
  SELECT * FROM claimed;
$function$;

CREATE OR REPLACE FUNCTION public.service_complete_acst_email_notification(
  p_notification_id uuid,
  p_success boolean,
  p_error text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
DECLARE
  v_updated integer;
BEGIN
  UPDATE private.acst_notification_outbox
     SET delivery_status = CASE WHEN p_success THEN 'sent' ELSE 'failed' END,
         sent_at = CASE WHEN p_success THEN now() ELSE NULL END,
         last_error = CASE WHEN p_success THEN NULL ELSE left(COALESCE(p_error, 'Email delivery failed.'), 2000) END,
         updated_at = now()
   WHERE id = p_notification_id
     AND channel = 'email'
     AND notification_kind IN ('exam_schedule', 'registration_confirmation', 'result_published')
     AND delivery_status = 'sending';

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_list_acst_result_sessions(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_acst_result_applicants(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_save_acst_session_results(uuid, uuid, text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_publish_acst_session_results(uuid, uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_public_acst_result_sessions() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_public_acst_result(uuid, text, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.service_claim_acst_email_notifications(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.service_complete_acst_email_notification(uuid, boolean, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_list_acst_result_sessions(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_acst_result_applicants(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_save_acst_session_results(uuid, uuid, text, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_publish_acst_session_results(uuid, uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_public_acst_result_sessions() TO service_role;
GRANT EXECUTE ON FUNCTION public.get_public_acst_result(uuid, text, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.service_claim_acst_email_notifications(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.service_complete_acst_email_notification(uuid, boolean, text) TO service_role;

COMMIT;
