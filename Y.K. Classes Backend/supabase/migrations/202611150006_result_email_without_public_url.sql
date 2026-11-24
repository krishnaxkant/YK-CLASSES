-- Result publishing no longer generates or queues any public result URL.
BEGIN;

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
  v_base_url text := ''; -- Result checking is admin-only; no public result URL is generated.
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
      s.exam_date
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
      application_id, session_id, seat_assignment_id, result_id, channel, normalized_recipient,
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
    GROUP BY application_id, session_id, seat_assignment_id, result_id, channel, normalized_recipient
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
      )
    ),
    pg_catalog.format('acst-result:%s:%s:%s:%s', d.result_id, d.channel, d.normalized_recipient, 'v1')
  FROM deduplicated d
  ON CONFLICT (idempotency_key) DO NOTHING;

  GET DIAGNOSTICS v_queued_count = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'publishedCount', v_published_count,
    'notificationsQueued', v_queued_count,
    'message', 'ACST results published and notification jobs queued.'
  );
END;
$function$;

COMMIT;
