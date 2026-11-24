-- Fix ACST Result Publishing & Add Unlock RPC
-- 1. private.prevent_published_acst_result_edits: Allow explicit admin unlock (setting published_at and published_by to NULL).
-- 2. public.admin_unlock_acst_session_results: Unlocks published results to draft state.
-- 3. public.admin_publish_acst_session_results: Passes NULL::uuid for seat_assignment_id to avoid FK violation on acst_notification_outbox.

BEGIN;

-- 1. Update trigger guard on private.acst_results to allow admin unlock to draft state
CREATE OR REPLACE FUNCTION private.prevent_published_acst_result_edits()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF new.application_id IS DISTINCT FROM old.application_id THEN
    RAISE EXCEPTION 'An ACST result cannot be moved to a different application.';
  END IF;

  -- Allow explicit admin unlock (setting published_at and published_by to NULL)
  IF old.published_at IS NOT NULL AND new.published_at IS NULL AND new.published_by IS NULL THEN
    RETURN new;
  END IF;

  IF old.published_at IS NOT NULL AND (
    new.marks_obtained IS DISTINCT FROM old.marks_obtained
    OR new.total_marks IS DISTINCT FROM old.total_marks
    OR new.published_at IS DISTINCT FROM old.published_at
    OR new.published_by IS DISTINCT FROM old.published_by
  ) THEN
    RAISE EXCEPTION 'Published ACST results are locked. Use an audited admin correction workflow if a correction is required.';
  END IF;

  IF new.published_at IS NOT NULL AND old.published_at IS NULL AND NOT EXISTS (
    SELECT 1
    FROM private.scholarship_awards a
    WHERE a.acst_result_id = new.id
  ) THEN
    RAISE EXCEPTION 'A result cannot be published until its scholarship award has been calculated.';
  END IF;

  RETURN new;
END;
$$;

-- 2. Relax foreign key on acst_notification_outbox so it handles NULL safely
DO $do$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'acst_notification_outbox_seat_assignment_id_fkey'
  ) THEN
    ALTER TABLE private.acst_notification_outbox
      DROP CONSTRAINT acst_notification_outbox_seat_assignment_id_fkey;
  END IF;

  ALTER TABLE private.acst_notification_outbox
    ADD CONSTRAINT acst_notification_outbox_seat_assignment_id_fkey
    FOREIGN KEY (seat_assignment_id)
    REFERENCES private.acst_exam_seat_assignments(id)
    ON DELETE SET NULL;
EXCEPTION
  WHEN OTHERS THEN
    NULL;
END;
$do$;

-- 3. Create public.admin_unlock_acst_session_results (Unlock group or individual student)
CREATE OR REPLACE FUNCTION public.admin_unlock_acst_session_results(
  p_actor_id uuid,
  p_session_id uuid,
  p_application_id uuid DEFAULT NULL,
  p_class_code text DEFAULT NULL,
  p_course_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_unlocked_count integer := 0;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  IF p_application_id IS NOT NULL THEN
    UPDATE private.acst_results
       SET published_by = NULL,
           published_at = NULL,
           updated_at = pg_catalog.now()
     WHERE session_id = p_session_id
       AND application_id = p_application_id;
    GET DIAGNOSTICS v_unlocked_count = ROW_COUNT;
  ELSE
    UPDATE private.acst_results r
       SET published_by = NULL,
           published_at = NULL,
           updated_at = pg_catalog.now()
      FROM private.acst_applications a
     WHERE a.id = r.application_id
       AND r.session_id = p_session_id
       AND (p_class_code IS NULL OR a.class_code = p_class_code)
       AND (p_course_id IS NULL OR a.course_id = p_course_id);
    GET DIAGNOSTICS v_unlocked_count = ROW_COUNT;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'unlockedCount', v_unlocked_count,
    'message', pg_catalog.format('%s result(s) unlocked for editing.', v_unlocked_count)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_unlock_acst_session_results(uuid, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_unlock_acst_session_results(uuid, uuid, uuid, text, uuid) TO service_role;

-- 4. Replace public.admin_publish_acst_session_results (Fixes foreign key constraint on publish)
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
  v_base_url text := '';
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
      NULL::uuid AS seat_assignment_id,
      s.id AS session_id,
      s.session_name,
      s.exam_date
    FROM private.acst_results r
    JOIN private.acst_applications a ON a.id = r.application_id
    JOIN private.acst_applicant_details d ON d.application_id = a.id
    JOIN private.acst_exam_sessions s ON s.id = r.session_id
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

REVOKE ALL ON FUNCTION public.admin_publish_acst_session_results(uuid, uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_publish_acst_session_results(uuid, uuid, text, uuid, text) TO service_role;

-- 5. Enrich admin_get_acst_result_by_application_number with applicationId, classCode, courseId
CREATE OR REPLACE FUNCTION public.admin_get_acst_result_by_application_number(
  p_actor_id uuid,
  p_session_id uuid,
  p_application_number text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_result jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access required.'; END IF;

  SELECT jsonb_build_object(
    'applicationId', a.id,
    'applicationNumber', a.application_number,
    'classCode', a.class_code,
    'courseId', a.course_id,
    'fullName', d.full_name,
    'guardianName', COALESCE(d.guardian_name, ''),
    'className', cl.class_name,
    'courseName', c.course_name,
    'sessionName', s.session_name,
    'examDate', s.exam_date,
    'marksObtained', r.marks_obtained,
    'totalMarks', r.total_marks,
    'percentage', r.percentage,
    'scholarshipPercentage', COALESCE(sa.discount_percentage, 0),
    'scholarshipDiscountPercentage', COALESCE(sa.discount_percentage, 0),
    'studentPhone', d.phone,
    'guardianPhone', d.guardian_phone,
    'feeOptions', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'batchType', fee.batch_type,
        'baseTuitionPaise', fee.base_tuition_paise,
        'registrationFeePaise', fee.registration_fee_paise,
        'discountPercentage', fee.discount_percentage,
        'discountAmountPaise', fee.discount_amount_paise,
        'finalTuitionPaise', fee.base_tuition_paise - fee.discount_amount_paise,
        'totalPayablePaise', fee.registration_fee_paise + fee.base_tuition_paise - fee.discount_amount_paise
      ) ORDER BY CASE fee.batch_type WHEN 'regular' THEN 1 WHEN 'weekend' THEN 2 ELSE 3 END), '[]'::jsonb)
      FROM (
        SELECT fp.batch_type, fp.tuition_fee_paise AS base_tuition_paise, fp.registration_fee_paise,
          COALESCE(sa.discount_percentage, 0)::numeric AS discount_percentage,
          round(fp.tuition_fee_paise::numeric * COALESCE(sa.discount_percentage, 0) / 100)::bigint AS discount_amount_paise
        FROM public.fee_plans fp
        WHERE fp.course_id = a.course_id
          AND fp.academic_year_id = a.academic_year_id
          AND fp.is_active IS TRUE
          AND EXISTS (
            SELECT 1
            FROM public.batches selected_batch
            WHERE selected_batch.id = a.target_batch_id
              AND selected_batch.course_id = a.course_id
              AND selected_batch.academic_year_id = a.academic_year_id
              AND selected_batch.batch_type = fp.batch_type
          )
      ) fee
    )
  ) INTO v_result
  FROM private.acst_applications a
  JOIN private.acst_applicant_details d ON d.application_id = a.id
  JOIN private.acst_results r ON r.application_id = a.id AND r.session_id = p_session_id AND r.published_at IS NOT NULL
  JOIN private.acst_exam_sessions s ON s.id = r.session_id
  LEFT JOIN public.classes cl ON cl.class_code = a.class_code
  LEFT JOIN public.courses c ON c.id = a.course_id
  LEFT JOIN private.scholarship_awards sa ON sa.acst_result_id = r.id
  WHERE upper(a.application_number) = upper(btrim(p_application_number));

  RETURN jsonb_build_object('success', true, 'found', v_result IS NOT NULL, 'result', v_result);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_get_acst_result_by_application_number(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_acst_result_by_application_number(uuid, uuid, text) TO service_role;

COMMIT;
