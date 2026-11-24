-- ============================================================================
-- Y.K. CLASSES: CONSOLIDATED MASTER SQL MIGRATION (LATEST PENDING FIXES)
-- ============================================================================
-- Instructions:
-- 1. Open your Supabase Dashboard: https://supabase.com/dashboard
-- 2. Select your project -> Go to "SQL Editor" on the left menu.
-- 3. Click "+ New query", paste this entire script, and click "Run".
-- 4. It will apply all pending bug fixes, unlock RPC, and table columns safely.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. FIX ACST RESULT LOCK GUARD TRIGGER (Allows Admin Unlock)
-- ----------------------------------------------------------------------------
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

  -- Allow explicit admin unlock (clearing published_at and published_by)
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


-- ----------------------------------------------------------------------------
-- 2. RELAX FOREIGN KEY ON NOTIFICATION OUTBOX
-- ----------------------------------------------------------------------------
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


-- ----------------------------------------------------------------------------
-- 3. CREATE RPC: admin_unlock_acst_session_results (Group or Student Unlock)
-- ----------------------------------------------------------------------------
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
     WHERE r.session_id = p_session_id
       AND a.id = r.application_id
       AND (p_class_code IS NULL OR a.class_code = p_class_code)
       AND (p_course_id IS NULL OR a.course_id = p_course_id);
    GET DIAGNOSTICS v_unlocked_count = ROW_COUNT;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'unlockedCount', v_unlocked_count,
    'message', pg_catalog.format('Unlocked %s result(s) for editing.', v_unlocked_count)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_unlock_acst_session_results(uuid, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_unlock_acst_session_results(uuid, uuid, uuid, text, uuid) TO service_role;


-- ----------------------------------------------------------------------------
-- 4. FIX RPC: admin_publish_acst_session_results (Passes NULL seat_assignment_id)
-- ----------------------------------------------------------------------------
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
  v_published_count integer := 0;
  v_queued_count integer := 0;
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
    RAISE EXCEPTION 'Results can only be published for completed ACST sessions.';
  END IF;

  -- 1. Calculate scholarship awards for draft results in this group
  INSERT INTO private.scholarship_awards (
    acst_result_id, slab_id, scholarship_percentage, discount_percentage,
    valid_until, calculated_by
  )
  SELECT
    r.id,
    slab.id,
    slab.scholarship_percentage,
    slab.discount_percentage,
    (s.exam_date + INTERVAL '30 days')::date,
    p_actor_id
  FROM private.acst_results r
  JOIN private.acst_applications a ON a.id = r.application_id
  JOIN private.acst_exam_sessions s ON s.id = r.session_id
  CROSS JOIN LATERAL (
    SELECT sl.id, sl.scholarship_percentage, sl.discount_percentage
    FROM private.scholarship_slabs sl
    WHERE sl.is_active IS TRUE
      AND r.percentage >= sl.min_percentage
      AND r.percentage <= sl.max_percentage
    ORDER BY sl.scholarship_percentage DESC
    LIMIT 1
  ) slab
  WHERE r.session_id = p_session_id
    AND a.class_code = p_class_code
    AND a.course_id = p_course_id
    AND r.published_at IS NULL
  ON CONFLICT (acst_result_id) DO UPDATE
    SET slab_id = EXCLUDED.slab_id,
        scholarship_percentage = EXCLUDED.scholarship_percentage,
        discount_percentage = EXCLUDED.discount_percentage,
        valid_until = EXCLUDED.valid_until,
        calculated_by = EXCLUDED.calculated_by;

  -- 2. Mark draft results as published
  UPDATE private.acst_results r
     SET published_at = pg_catalog.now(),
         published_by = p_actor_id,
         updated_at = pg_catalog.now()
    FROM private.acst_applications a
   WHERE a.id = r.application_id
     AND r.session_id = p_session_id
     AND a.class_code = p_class_code
     AND a.course_id = p_course_id
     AND r.published_at IS NULL;

  GET DIAGNOSTICS v_published_count = ROW_COUNT;

  -- 3. Queue notification emails with NULL seat_assignment_id (FK safe)
  WITH deduplicated AS (
    SELECT DISTINCT ON (r.id, n.channel, n.normalized_recipient)
      r.id AS result_id,
      a.id AS application_id,
      r.session_id,
      NULL::uuid AS seat_assignment_id,
      n.channel,
      n.recipient,
      n.normalized_recipient,
      n.recipient_roles,
      a.application_number,
      d.full_name,
      cl.class_name,
      cl.class_code,
      c.course_name,
      s.session_name,
      s.exam_date
    FROM private.acst_results r
    JOIN private.acst_applications a ON a.id = r.application_id
    JOIN private.acst_applicant_details d ON d.application_id = a.id
    JOIN private.acst_exam_sessions s ON s.id = r.session_id
    JOIN public.classes cl ON cl.class_code = a.class_code
    JOIN public.courses c ON c.id = a.course_id
    CROSS JOIN LATERAL (
      VALUES
        ('email'::text, d.guardian_email, lower(btrim(d.guardian_email)), ARRAY['guardian'::text]),
        ('email'::text, d.email, lower(btrim(d.email)), ARRAY['student'::text])
    ) AS n(channel, recipient, normalized_recipient, recipient_roles)
    WHERE r.session_id = p_session_id
      AND a.class_code = p_class_code
      AND a.course_id = p_course_id
      AND r.published_at >= pg_catalog.now() - INTERVAL '1 minute'
      AND n.recipient IS NOT NULL
      AND btrim(n.recipient) <> ''
    ORDER BY r.id, n.channel, n.normalized_recipient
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


-- ----------------------------------------------------------------------------
-- 5. ENRICH RPC: admin_get_acst_result_by_application_number
-- ----------------------------------------------------------------------------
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


-- ----------------------------------------------------------------------------
-- 6. CAREER RESUMES SUBJECT FIELD
-- ----------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.career_resumes
  ADD COLUMN IF NOT EXISTS subject text;

ALTER TABLE IF EXISTS public.career_applications
  ADD COLUMN IF NOT EXISTS subject text;


-- ----------------------------------------------------------------------------
-- 7. STUDENT DOB LOGIN FOR FEES-ONLY WITHDRAWN STUDENTS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.api_student_login_by_dob(
  p_roll_number text,
  p_date_of_birth date
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_student_id uuid;
  v_auth_email text;
BEGIN
  IF nullif(btrim(p_roll_number), '') IS NULL OR p_date_of_birth IS NULL THEN
    RETURN jsonb_build_object('success', false);
  END IF;

  SELECT s.user_id, l.auth_email
    INTO v_student_id, v_auth_email
  FROM public.students s
  JOIN public.profiles p ON p.id = s.user_id AND p.role = 'student' AND p.is_active IS TRUE
  JOIN private.student_private_details d ON d.student_id = s.user_id
  JOIN private.student_login_lookup l ON l.student_id = s.user_id AND l.roll_number = s.roll_number
  WHERE upper(s.roll_number) = upper(btrim(p_roll_number))
    AND d.date_of_birth = p_date_of_birth
    AND coalesce(s.portal_access_mode, 'active') <> 'closed';

  IF v_student_id IS NULL OR v_auth_email IS NULL THEN
    RETURN jsonb_build_object('success', false);
  END IF;

  RETURN jsonb_build_object('success', true, 'authEmail', v_auth_email);
END;
$function$;

REVOKE ALL ON FUNCTION public.api_student_login_by_dob(text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_student_login_by_dob(text, date) TO service_role;


-- ----------------------------------------------------------------------------
-- 8. ATTENDANCE CORRECTION AUDIT TRAIL
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.attendance_record_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_record_id uuid NOT NULL REFERENCES public.attendance_records(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL REFERENCES public.attendance_sessions(id) ON DELETE RESTRICT,
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  previous_status public.attendance_status,
  new_status public.attendance_status NOT NULL,
  changed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  change_type text NOT NULL CHECK (change_type IN ('submitted', 'corrected')),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS attendance_record_audit_initial_uidx
  ON public.attendance_record_audit(attendance_record_id) WHERE change_type = 'submitted';
CREATE INDEX IF NOT EXISTS attendance_record_audit_session_changed_idx
  ON public.attendance_record_audit(session_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS attendance_record_audit_student_changed_idx
  ON public.attendance_record_audit(student_id, changed_at DESC);

ALTER TABLE public.attendance_record_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_record_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.attendance_record_audit TO service_role;

CREATE OR REPLACE FUNCTION public.audit_attendance_record_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.attendance_record_audit(
      attendance_record_id, session_id, student_id, previous_status, new_status, changed_by, change_type
    ) VALUES (
      NEW.id, NEW.session_id, NEW.student_id, NULL, NEW.status, NEW.marked_by, 'submitted'
    );
  ELSIF OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO public.attendance_record_audit(
      attendance_record_id, session_id, student_id, previous_status, new_status, changed_by, change_type
    ) VALUES (
      NEW.id, NEW.session_id, NEW.student_id, OLD.status, NEW.status, NEW.marked_by, 'corrected'
    );
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS attendance_record_audit_trigger ON public.attendance_records;
CREATE TRIGGER attendance_record_audit_trigger
AFTER INSERT OR UPDATE OF status ON public.attendance_records
FOR EACH ROW EXECUTE FUNCTION public.audit_attendance_record_change();

REVOKE ALL ON FUNCTION public.audit_attendance_record_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.audit_attendance_record_change() TO service_role;

-- ----------------------------------------------------------------------------
-- 8. ALLOW TWINS/SIBLINGS ADMISSION WITH SAME EMAIL, PHONE & DOB
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS private.admin_admission_intents_one_active_student_idx;

CREATE UNIQUE INDEX admin_admission_intents_one_active_student_idx
  ON private.admin_admission_intents(lower(student_email), date_of_birth, lower(btrim(student_name)))
  WHERE status = 'prepared';

CREATE OR REPLACE FUNCTION public.admin_prepare_admission_intent(
  p_actor_id uuid,
  p_source text,
  p_application_number text,
  p_batch_id uuid,
  p_fee_plan_id uuid,
  p_direct_data jsonb,
  p_scholarship_percentage numeric DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_app_id uuid; v_name text; v_email text; v_phone text; v_dob date; v_guardian text; v_guardian_phone text; v_school text;
  v_class_code text; v_course_id uuid; v_year_id uuid; v_batch_id uuid; v_batch_type text; v_batch_name text; v_batch_start date;
  v_fee_plan_id uuid; v_registration bigint; v_base_tuition bigint; v_scholarship numeric(5,2) := COALESCE(p_scholarship_percentage, 0);
  v_award_id uuid; v_score numeric(5,2); v_discount bigint; v_final bigint; v_template_total bigint; v_template_count integer; v_template_min smallint; v_template_max smallint;
  v_first bigint := 0; v_schedule jsonb := '[]'::jsonb; v_item record; v_amount bigint; v_allocated bigint := 0;
  v_intent_id uuid; v_existing private.admin_admission_intents%ROWTYPE; v_request_matches boolean;
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('acst', 'direct') THEN RAISE EXCEPTION 'Select ACST or Direct admission.'; END IF;

  IF p_source = 'acst' THEN
    SELECT a.id, d.full_name, d.email, d.phone, d.date_of_birth, d.guardian_name, d.guardian_phone, d.school_name,
           a.class_code, a.course_id, a.academic_year_id, a.target_batch_id, b.batch_type, b.batch_name, b.starts_on,
           sa.id, sa.score_percentage, COALESCE(sa.discount_percentage, 0)
    INTO v_app_id, v_name, v_email, v_phone, v_dob, v_guardian, v_guardian_phone, v_school,
         v_class_code, v_course_id, v_year_id, v_batch_id, v_batch_type, v_batch_name, v_batch_start,
         v_award_id, v_score, v_scholarship
    FROM private.acst_applications a
    JOIN private.acst_applicant_details d ON d.application_id = a.id
    JOIN private.acst_results r ON r.application_id = a.id AND r.published_at IS NOT NULL
    JOIN public.batches b ON b.id = a.target_batch_id
    LEFT JOIN private.scholarship_awards sa ON sa.acst_result_id = r.id
    WHERE upper(a.application_number) = upper(btrim(p_application_number));
    IF v_app_id IS NULL THEN RAISE EXCEPTION 'Published ACST application not found.'; END IF;
    IF EXISTS (SELECT 1 FROM public.admission_applications aa WHERE aa.acst_application_id = v_app_id) THEN
      RAISE EXCEPTION 'This ACST application has already been admitted.';
    END IF;
    IF p_batch_id IS NOT NULL AND p_batch_id <> v_batch_id THEN RAISE EXCEPTION 'ACST admission must use the original selected target batch.'; END IF;
    IF v_batch_id IS NULL THEN RAISE EXCEPTION 'No target batch is linked to this ACST application.'; END IF;
    v_fee_plan_id := p_fee_plan_id;
    IF v_award_id IS NULL THEN RAISE EXCEPTION 'Published ACST result has no scholarship award snapshot. Review the active scholarship policy before admission.'; END IF;
  ELSE
    v_name := nullif(btrim(p_direct_data->>'studentName'), '');
    v_email := lower(btrim(coalesce(p_direct_data->>'studentEmail', '')));
    v_phone := btrim(coalesce(p_direct_data->>'studentPhone', ''));
    v_dob := (p_direct_data->>'dateOfBirth')::date;
    v_guardian := nullif(btrim(p_direct_data->>'guardianName'), '');
    v_guardian_phone := btrim(coalesce(p_direct_data->>'guardianPhone', ''));
    v_school := nullif(btrim(p_direct_data->>'schoolName'), '');
    v_batch_id := p_batch_id;
    SELECT b.course_id, b.academic_year_id, b.batch_type, b.batch_name, b.starts_on, c.class_code
    INTO v_course_id, v_year_id, v_batch_type, v_batch_name, v_batch_start, v_class_code
    FROM public.batches b JOIN public.courses c ON c.id = b.course_id
    JOIN public.classes cl ON cl.class_code = c.class_code
    WHERE b.id = v_batch_id AND b.is_active IS TRUE AND c.is_active IS TRUE AND cl.is_active IS TRUE;
    IF v_course_id IS NULL THEN RAISE EXCEPTION 'Select an active course batch.'; END IF;
    v_fee_plan_id := p_fee_plan_id;
    IF v_name IS NULL OR char_length(v_name) < 2 OR v_guardian IS NULL OR v_dob IS NULL OR v_dob > v_today
       OR v_email !~* '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+$'
       OR v_phone !~ '^[0-9+() .-]{7,20}$' OR v_guardian_phone !~ '^[0-9+() .-]{7,20}$' THEN
      RAISE EXCEPTION 'Enter valid student name, email, mobile, date of birth and guardian mobile.';
    END IF;

    -- Check for duplicate active enrollment for the SAME student identity (email, DOB AND student name)
    -- This allows twins/siblings sharing email/phone/DOB but with different names to enroll seamlessly
    IF EXISTS (
      SELECT 1 FROM private.student_private_details d
      JOIN public.enrollments e ON e.student_id = d.student_id AND e.status = 'active'
      LEFT JOIN public.profiles p ON p.id = d.student_id
      LEFT JOIN public.admission_applications aa ON aa.id = e.admission_application_id
      WHERE lower(d.student_email) = v_email
        AND d.date_of_birth = v_dob
        AND (
          lower(btrim(coalesce(p.full_name, ''))) = lower(btrim(v_name))
          OR lower(btrim(coalesce(aa.applicant_name, ''))) = lower(btrim(v_name))
        )
    ) THEN
      RAISE EXCEPTION 'This student already has an active enrollment. Use the existing student roll number instead of creating a duplicate account.';
    END IF;
  END IF;

  IF v_scholarship < 0 OR v_scholarship > 100 THEN RAISE EXCEPTION 'Scholarship must be between 0 and 100 percent.'; END IF;
  SELECT fp.id, fp.registration_fee_paise, fp.tuition_fee_paise
  INTO v_fee_plan_id, v_registration, v_base_tuition
  FROM public.fee_plans fp
  WHERE fp.id = v_fee_plan_id AND fp.course_id = v_course_id AND fp.academic_year_id = v_year_id
    AND fp.batch_type = v_batch_type AND fp.is_active IS TRUE;
  IF v_fee_plan_id IS NULL THEN RAISE EXCEPTION 'No active fee plan matches the selected course, year and batch type.'; END IF;

  SELECT count(*)::integer, COALESCE(sum(t.amount_paise), 0)::bigint, min(t.installment_number), max(t.installment_number)
  INTO v_template_count, v_template_total, v_template_min, v_template_max
  FROM public.fee_plan_installment_templates t WHERE t.fee_plan_id = v_fee_plan_id;
  IF v_template_count <> 3 OR v_template_min <> 1 OR v_template_max <> 3 OR v_template_total <= 0 THEN
    RAISE EXCEPTION 'The selected fee plan must have installment templates numbered 1, 2 and 3.';
  END IF;

  v_discount := round(v_base_tuition::numeric * v_scholarship / 100)::bigint;
  v_final := v_base_tuition - v_discount;
  FOR v_item IN
    SELECT t.*, row_number() OVER (ORDER BY t.installment_number) AS row_num,
           count(*) OVER () AS row_count
    FROM public.fee_plan_installment_templates t
    WHERE t.fee_plan_id = v_fee_plan_id
    ORDER BY t.installment_number
  LOOP
    IF v_item.row_num = v_item.row_count THEN
      v_amount := v_final - v_allocated;
    ELSE
      v_amount := round(v_final::numeric * v_item.amount_paise / v_template_total)::bigint;
      v_allocated := v_allocated + v_amount;
    END IF;
    IF v_amount <= 0 THEN RAISE EXCEPTION 'The scholarship-adjusted tuition is too small to create three positive installments.'; END IF;
    IF v_item.row_num = 1 THEN v_first := v_amount; END IF;
    v_schedule := v_schedule || jsonb_build_array(jsonb_build_object(
      'installmentNumber', v_item.installment_number,
      'label', v_item.label,
      'amountPaise', v_amount,
      'daysAfterEnrollment', v_item.days_after_enrollment,
      'dueDate', v_today + v_item.days_after_enrollment
    ));
  END LOOP;
  IF v_first <= 0 THEN RAISE EXCEPTION 'The first tuition installment must be greater than zero.'; END IF;

  -- Serialize attempts for the same student identity including student_name
  PERFORM pg_advisory_xact_lock(hashtextextended(lower(v_email) || '|' || v_dob::text || '|' || lower(btrim(v_name)), 0));
  SELECT * INTO v_existing
  FROM private.admin_admission_intents
  WHERE lower(student_email) = lower(v_email)
    AND date_of_birth = v_dob
    AND lower(btrim(student_name)) = lower(btrim(v_name))
    AND status = 'prepared'
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.created_by <> p_actor_id THEN
      RAISE EXCEPTION 'An active admission draft for this student is already owned by another administrator. Ask that administrator to finish or cancel the draft before retrying.';
    END IF;
    v_request_matches := v_existing.source = p_source
      AND v_existing.batch_id = v_batch_id
      AND v_existing.fee_plan_id = v_fee_plan_id
      AND v_existing.scholarship_percentage = v_scholarship
      AND (p_source <> 'acst' OR v_existing.acst_application_id = v_app_id);
    SELECT b.batch_name, b.batch_type, b.starts_on
    INTO v_batch_name, v_batch_type, v_batch_start
    FROM public.batches b WHERE b.id = v_existing.batch_id;

    RETURN jsonb_build_object(
      'success', true, 'intentId', v_existing.id, 'source', v_existing.source,
      'studentName', v_existing.student_name, 'studentEmail', v_existing.student_email,
      'studentPhone', v_existing.student_phone, 'guardianName', v_existing.guardian_name,
      'guardianPhone', v_existing.guardian_phone, 'classCode', v_existing.class_code,
      'courseId', v_existing.course_id, 'academicYearId', v_existing.academic_year_id,
      'batchId', v_existing.batch_id, 'batchName', v_batch_name,
      'batchType', v_batch_type, 'batchStartDate', v_batch_start,
      'feePlanId', v_existing.fee_plan_id, 'registrationFeePaise', v_existing.registration_fee_paise,
      'baseTuitionPaise', v_existing.base_tuition_paise,
      'scholarshipPercentage', v_existing.scholarship_percentage,
      'discountPaise', v_existing.discount_amount_paise,
      'finalTuitionPaise', v_existing.final_tuition_paise,
      'installments', v_existing.installment_schedule,
      'firstInstallmentPaise', v_existing.first_installment_paise,
      'expectedFirstPaymentPaise', v_existing.expected_first_payment_paise,
      'reusedExisting', true, 'existingOrder', v_existing.razorpay_order_id IS NOT NULL,
      'requestMatchesExisting', v_request_matches,
      'message', 'An existing prepared admission draft for this student was resumed. Verify the displayed batch and fee details before continuing.'
    );
  END IF;

  INSERT INTO private.admin_admission_intents(
    source, acst_application_id, student_name, student_email, student_phone, date_of_birth,
    guardian_name, guardian_phone, school_name, class_code, course_id, academic_year_id,
    batch_id, fee_plan_id, scholarship_percentage, scholarship_award_id, acst_score_percentage,
    registration_fee_paise, base_tuition_paise, discount_amount_paise, final_tuition_paise,
    installment_schedule, first_installment_paise, expected_first_payment_paise, created_by
  ) VALUES (
    p_source, v_app_id, v_name, v_email, v_phone, v_dob,
    v_guardian, v_guardian_phone, v_school, v_class_code, v_course_id, v_year_id,
    v_batch_id, v_fee_plan_id, v_scholarship, v_award_id, v_score,
    v_registration, v_base_tuition, v_discount, v_final,
    v_schedule, v_first, v_registration + v_first, p_actor_id
  ) RETURNING id INTO v_intent_id;

  RETURN jsonb_build_object(
    'success', true, 'intentId', v_intent_id, 'source', p_source,
    'studentName', v_name, 'studentEmail', v_email, 'studentPhone', v_phone,
    'guardianName', v_guardian, 'guardianPhone', v_guardian_phone,
    'classCode', v_class_code, 'courseId', v_course_id, 'academicYearId', v_year_id,
    'batchId', v_batch_id, 'batchName', v_batch_name, 'batchType', v_batch_type, 'batchStartDate', v_batch_start,
    'feePlanId', v_fee_plan_id, 'registrationFeePaise', v_registration,
    'baseTuitionPaise', v_base_tuition, 'scholarshipPercentage', v_scholarship,
    'discountPaise', v_discount, 'finalTuitionPaise', v_final,
    'installments', v_schedule, 'firstInstallmentPaise', v_first,
    'expectedFirstPaymentPaise', v_registration + v_first
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_prepare_admission_intent(uuid, text, text, uuid, uuid, jsonb, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_prepare_admission_intent(uuid, text, text, uuid, uuid, jsonb, numeric) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
