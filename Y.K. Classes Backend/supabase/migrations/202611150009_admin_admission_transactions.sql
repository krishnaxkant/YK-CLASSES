-- Admin ACST/direct admission intents and atomic cash/online admission finalization.
-- The online first checkout collects registration + first tuition installment together.
BEGIN;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS registration_component_paise bigint NOT NULL DEFAULT 0 CHECK (registration_component_paise >= 0),
  ADD COLUMN IF NOT EXISTS installment_component_paise bigint NOT NULL DEFAULT 0 CHECK (installment_component_paise >= 0);

DO $do$
DECLARE v_constraint record;
BEGIN
  FOR v_constraint IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%purpose%'
  LOOP
    EXECUTE format('ALTER TABLE public.payments DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
  ALTER TABLE public.payments ADD CONSTRAINT payments_purpose_reference_check CHECK (
    (purpose::text = 'registration' AND admission_application_id IS NOT NULL AND fee_installment_id IS NULL)
    OR (purpose::text = 'installment' AND admission_application_id IS NULL AND fee_installment_id IS NOT NULL)
    OR (purpose::text = 'admission_bundle' AND admission_application_id IS NOT NULL AND fee_installment_id IS NOT NULL
        AND registration_component_paise >= 0 AND installment_component_paise > 0
        AND amount_paise = registration_component_paise + installment_component_paise)
  ) NOT VALID;
END;
$do$;

ALTER TABLE public.enrollment_fee_summaries
  ADD COLUMN IF NOT EXISTS discount_source text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS manual_scholarship_granted_by uuid REFERENCES public.profiles(id);
UPDATE public.enrollment_fee_summaries
SET discount_source = CASE WHEN scholarship_award_id IS NOT NULL THEN 'acst_award' ELSE 'none' END;

DO $do$
DECLARE v_constraint record;
BEGIN
  FOR v_constraint IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.enrollment_fee_summaries'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%scholarship_award_id%'
  LOOP
    EXECUTE format('ALTER TABLE public.enrollment_fee_summaries DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
  ALTER TABLE public.enrollment_fee_summaries ADD CONSTRAINT enrollment_fee_summaries_discount_source_check CHECK (
    (scholarship_award_id IS NOT NULL AND acst_score_percentage IS NOT NULL AND discount_source = 'acst_award' AND manual_scholarship_granted_by IS NULL)
    OR (scholarship_award_id IS NULL AND acst_score_percentage IS NULL AND discount_source = 'none' AND discount_percentage = 0 AND manual_scholarship_granted_by IS NULL)
    OR (scholarship_award_id IS NULL AND acst_score_percentage IS NULL AND discount_source = 'admin_manual' AND manual_scholarship_granted_by IS NOT NULL)
  ) NOT VALID;
END;
$do$;

CREATE OR REPLACE FUNCTION private.validate_enrollment_fee_summary()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_acst_application_id uuid;
  v_expected_tuition bigint;
  v_expected_registration bigint;
  v_award_score numeric(5,2);
  v_award_discount numeric(5,2);
  v_award_application_id uuid;
  v_result_published_at timestamptz;
BEGIN
  SELECT aa.acst_application_id, fp.tuition_fee_paise, fp.registration_fee_paise
  INTO v_acst_application_id, v_expected_tuition, v_expected_registration
  FROM public.enrollments e
  JOIN public.fee_plans fp ON fp.id = e.fee_plan_id
  LEFT JOIN public.admission_applications aa ON aa.id = e.admission_application_id
  WHERE e.id = NEW.enrollment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Enrollment or fee plan not found.'; END IF;
  IF NEW.base_tuition_paise IS DISTINCT FROM v_expected_tuition OR NEW.registration_fee_paise IS DISTINCT FROM v_expected_registration THEN
    RAISE EXCEPTION 'Fee summary base tuition and registration fee must match the selected fee plan.';
  END IF;
  IF NEW.discount_amount_paise IS DISTINCT FROM round(NEW.base_tuition_paise::numeric * NEW.discount_percentage / 100)::bigint
     OR NEW.final_tuition_paise IS DISTINCT FROM NEW.base_tuition_paise - NEW.discount_amount_paise
     OR NEW.total_payable_paise IS DISTINCT FROM NEW.final_tuition_paise + NEW.registration_fee_paise THEN
    RAISE EXCEPTION 'Fee summary amounts do not match the scholarship calculation.';
  END IF;

  IF v_acst_application_id IS NULL THEN
    IF NEW.scholarship_award_id IS NOT NULL OR NEW.acst_score_percentage IS NOT NULL THEN
      RAISE EXCEPTION 'A direct admission cannot use an ACST scholarship award.';
    END IF;
    IF NEW.discount_percentage > 0 THEN
      IF NEW.discount_source <> 'admin_manual' OR NEW.manual_scholarship_granted_by IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.profiles p WHERE p.id = NEW.manual_scholarship_granted_by AND p.role = 'admin' AND p.is_active IS TRUE
      ) THEN RAISE EXCEPTION 'Manual scholarship requires an active administrator approval.'; END IF;
    ELSIF NEW.discount_source <> 'none' OR NEW.manual_scholarship_granted_by IS NOT NULL THEN
      RAISE EXCEPTION 'No-discount fee summary must use discount_source none.';
    END IF;
  ELSE
    IF NEW.scholarship_award_id IS NULL THEN RAISE EXCEPTION 'An ACST-linked enrollment must include its published scholarship award.'; END IF;
    SELECT a.score_percentage, a.discount_percentage, r.application_id, r.published_at
    INTO v_award_score, v_award_discount, v_award_application_id, v_result_published_at
    FROM private.scholarship_awards a JOIN private.acst_results r ON r.id = a.acst_result_id
    WHERE a.id = NEW.scholarship_award_id;
    IF NOT FOUND OR v_award_application_id IS DISTINCT FROM v_acst_application_id OR v_result_published_at IS NULL THEN
      RAISE EXCEPTION 'Scholarship award does not match the published ACST application result.';
    END IF;
    IF NEW.acst_score_percentage IS DISTINCT FROM v_award_score OR NEW.discount_percentage IS DISTINCT FROM v_award_discount OR NEW.discount_source <> 'acst_award' OR NEW.manual_scholarship_granted_by IS NOT NULL THEN
      RAISE EXCEPTION 'ACST scholarship values must match the immutable published award.';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TABLE IF NOT EXISTS private.admin_admission_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('acst', 'direct')),
  acst_application_id uuid REFERENCES private.acst_applications(id),
  student_name text NOT NULL,
  student_email text NOT NULL,
  student_phone text NOT NULL,
  date_of_birth date NOT NULL,
  guardian_name text,
  guardian_phone text NOT NULL,
  school_name text,
  class_code text NOT NULL REFERENCES public.classes(class_code),
  course_id uuid NOT NULL REFERENCES public.courses(id),
  academic_year_id uuid NOT NULL REFERENCES public.academic_years(id),
  batch_id uuid NOT NULL REFERENCES public.batches(id),
  fee_plan_id uuid NOT NULL REFERENCES public.fee_plans(id),
  scholarship_percentage numeric(5,2) NOT NULL DEFAULT 0 CHECK (scholarship_percentage BETWEEN 0 AND 100),
  scholarship_award_id uuid REFERENCES private.scholarship_awards(id),
  acst_score_percentage numeric(5,2),
  registration_fee_paise bigint NOT NULL CHECK (registration_fee_paise >= 0),
  base_tuition_paise bigint NOT NULL CHECK (base_tuition_paise >= 0),
  discount_amount_paise bigint NOT NULL CHECK (discount_amount_paise >= 0),
  final_tuition_paise bigint NOT NULL CHECK (final_tuition_paise >= 0),
  installment_schedule jsonb NOT NULL CHECK (jsonb_typeof(installment_schedule) = 'array' AND jsonb_array_length(installment_schedule) = 3),
  first_installment_paise bigint NOT NULL CHECK (first_installment_paise > 0),
  expected_first_payment_paise bigint NOT NULL CHECK (expected_first_payment_paise > 0),
  razorpay_order_id text UNIQUE,
  status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'completed', 'cancelled')),
  admission_application_id uuid UNIQUE REFERENCES public.admission_applications(id),
  student_id uuid UNIQUE REFERENCES public.students(user_id),
  enrollment_id uuid UNIQUE REFERENCES public.enrollments(id),
  created_by uuid NOT NULL REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK ((source = 'acst' AND acst_application_id IS NOT NULL) OR (source = 'direct' AND acst_application_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS admin_admission_intents_one_active_student_idx
  ON private.admin_admission_intents(lower(student_email), date_of_birth)
  WHERE status = 'prepared';
CREATE UNIQUE INDEX IF NOT EXISTS admin_admission_intents_one_active_acst_application_idx
  ON private.admin_admission_intents(acst_application_id)
  WHERE status = 'prepared' AND acst_application_id IS NOT NULL;
REVOKE ALL ON TABLE private.admin_admission_intents FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE private.admin_admission_intents TO service_role;
GRANT USAGE ON SCHEMA private TO service_role;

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
  v_intent_id uuid; v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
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
    IF EXISTS (SELECT 1 FROM private.student_private_details d JOIN public.enrollments e ON e.student_id = d.student_id AND e.status = 'active' WHERE lower(d.student_email) = v_email AND d.date_of_birth = v_dob) THEN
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

CREATE OR REPLACE FUNCTION public.admin_get_admission_intent_for_payment(
  p_actor_id uuid, p_intent_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_intent private.admin_admission_intents%ROWTYPE;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;
  SELECT * INTO v_intent FROM private.admin_admission_intents WHERE id = p_intent_id AND created_by = p_actor_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Admission intent not found.'; END IF;
  RETURN jsonb_build_object('success', true, 'intentId', v_intent.id, 'status', v_intent.status,
    'studentId', v_intent.student_id, 'rollNumber', (SELECT s.roll_number FROM public.students s WHERE s.user_id = v_intent.student_id),
    'studentName', v_intent.student_name, 'studentEmail', v_intent.student_email,
    'expectedFirstPaymentPaise', v_intent.expected_first_payment_paise,
    'registrationFeePaise', v_intent.registration_fee_paise,
    'firstInstallmentPaise', v_intent.first_installment_paise,
    'razorpayOrderId', v_intent.razorpay_order_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_attach_admission_order(
  p_actor_id uuid, p_intent_id uuid, p_razorpay_order_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;
  UPDATE private.admin_admission_intents
  SET razorpay_order_id = p_razorpay_order_id
  WHERE id = p_intent_id AND created_by = p_actor_id AND status = 'prepared' AND razorpay_order_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Admission payment intent is no longer available.'; END IF;
  RETURN jsonb_build_object('success', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_cancel_admission_intent(
  p_actor_id uuid, p_intent_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;
  UPDATE private.admin_admission_intents SET status = 'cancelled'
  WHERE id = p_intent_id AND created_by = p_actor_id AND status = 'prepared' AND razorpay_order_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'This admission draft cannot be cancelled after an online payment order has been created.'; END IF;
  RETURN jsonb_build_object('success', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_finalize_admission_intent(
  p_actor_id uuid,
  p_intent_id uuid,
  p_student_id uuid,
  p_auth_email text,
  p_payment_method text,
  p_gateway_order_id text,
  p_gateway_payment_id text,
  p_amount_paise bigint,
  p_receipt_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_intent private.admin_admission_intents%ROWTYPE;
  v_application_id uuid; v_enrollment_id uuid; v_roll_number text; v_admission_year smallint;
  v_first_installment_id uuid; v_inserted_installment_id uuid; v_item jsonb; v_amount bigint; v_due_date date; v_gateway text; v_order_ref text;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;
  IF p_payment_method NOT IN ('cash', 'razorpay') THEN RAISE EXCEPTION 'Select Cash or Online payment.'; END IF;
  SELECT * INTO v_intent FROM private.admin_admission_intents WHERE id = p_intent_id AND created_by = p_actor_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Admission intent not found.'; END IF;
  IF v_intent.status = 'completed' THEN
    SELECT s.roll_number INTO v_roll_number FROM public.students s WHERE s.user_id = v_intent.student_id;
    RETURN jsonb_build_object('success', true, 'alreadyCompleted', true, 'rollNumber', v_roll_number, 'studentId', v_intent.student_id, 'enrollmentId', v_intent.enrollment_id);
  END IF;
  IF v_intent.status <> 'prepared' THEN RAISE EXCEPTION 'Admission intent is not active.'; END IF;
  IF p_student_id IS NULL OR nullif(btrim(p_auth_email), '') IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_student_id AND lower(u.email) = lower(p_auth_email)) THEN RAISE EXCEPTION 'A matching authenticated student account is required.'; END IF;
  IF p_amount_paise IS DISTINCT FROM v_intent.expected_first_payment_paise THEN RAISE EXCEPTION 'Received amount does not match registration fee plus first tuition installment.'; END IF;
  IF p_payment_method = 'razorpay' AND (v_intent.razorpay_order_id IS NULL OR p_gateway_order_id IS DISTINCT FROM v_intent.razorpay_order_id OR nullif(btrim(p_gateway_payment_id), '') IS NULL) THEN
    RAISE EXCEPTION 'Verified Razorpay order/payment details are required.';
  END IF;
  IF p_payment_method = 'cash' AND v_intent.razorpay_order_id IS NOT NULL THEN RAISE EXCEPTION 'This admission intent was created for online payment.'; END IF;

  v_admission_year := extract(year FROM (now() AT TIME ZONE 'Asia/Kolkata'))::smallint;
  v_roll_number := private.allocate_student_roll_number(v_admission_year, v_intent.class_code);
  INSERT INTO public.admission_applications(
    applicant_name, applicant_email, applicant_phone, date_of_birth, guardian_name, guardian_phone,
    school_name, class_code, course_id, fee_plan_id, registration_fee_paise, status, enrolled_student_id, acst_application_id, razorpay_order_id
  ) VALUES (
    v_intent.student_name, v_intent.student_email, v_intent.student_phone, v_intent.date_of_birth,
    v_intent.guardian_name, v_intent.guardian_phone, v_intent.school_name, v_intent.class_code,
    v_intent.course_id, v_intent.fee_plan_id, v_intent.registration_fee_paise, 'enrolled', p_student_id, v_intent.acst_application_id,
    CASE WHEN p_payment_method = 'razorpay' THEN p_gateway_order_id ELSE NULL END
  ) RETURNING id INTO v_application_id;

  INSERT INTO public.students(user_id, roll_number, admission_year, class_code, school_name)
  VALUES (p_student_id, v_roll_number, v_admission_year, v_intent.class_code, v_intent.school_name);
  INSERT INTO private.student_private_details(student_id, date_of_birth, student_email, student_phone, guardian_name, guardian_phone)
  VALUES (p_student_id, v_intent.date_of_birth, v_intent.student_email, v_intent.student_phone, v_intent.guardian_name, v_intent.guardian_phone);
  INSERT INTO private.student_login_lookup(student_id, roll_number, auth_email)
  VALUES (p_student_id, v_roll_number, p_auth_email);

  INSERT INTO public.enrollments(student_id, course_id, fee_plan_id, batch_id, academic_year_id, admission_application_id, status)
  VALUES (p_student_id, v_intent.course_id, v_intent.fee_plan_id, v_intent.batch_id, v_intent.academic_year_id, v_application_id, 'active')
  RETURNING id INTO v_enrollment_id;

  INSERT INTO public.enrollment_fee_summaries(
    enrollment_id, scholarship_award_id, acst_score_percentage, base_tuition_paise,
    discount_percentage, discount_amount_paise, final_tuition_paise, registration_fee_paise,
    total_payable_paise, discount_source, manual_scholarship_granted_by
  ) VALUES (
    v_enrollment_id, v_intent.scholarship_award_id, v_intent.acst_score_percentage,
    v_intent.base_tuition_paise, v_intent.scholarship_percentage, v_intent.discount_amount_paise,
    v_intent.final_tuition_paise, v_intent.registration_fee_paise,
    v_intent.final_tuition_paise + v_intent.registration_fee_paise,
    CASE WHEN v_intent.scholarship_award_id IS NOT NULL THEN 'acst_award' WHEN v_intent.scholarship_percentage > 0 THEN 'admin_manual' ELSE 'none' END,
    CASE WHEN v_intent.scholarship_award_id IS NULL AND v_intent.scholarship_percentage > 0 THEN p_actor_id ELSE NULL END
  );

  FOR v_item IN SELECT value FROM jsonb_array_elements(v_intent.installment_schedule) LOOP
    v_amount := (v_item->>'amountPaise')::bigint;
    v_due_date := (v_item->>'dueDate')::date;
    INSERT INTO public.fee_installments(
      enrollment_id, installment_number, label, amount_paise, amount_paid_paise, due_date, status, paid_at
    ) VALUES (
      v_enrollment_id, (v_item->>'installmentNumber')::smallint, v_item->>'label', v_amount,
      CASE WHEN (v_item->>'installmentNumber')::integer = 1 THEN v_amount ELSE 0 END,
      v_due_date,
      CASE WHEN (v_item->>'installmentNumber')::integer = 1 THEN 'paid'::public.installment_status ELSE 'pending'::public.installment_status END,
      CASE WHEN (v_item->>'installmentNumber')::integer = 1 THEN now() ELSE NULL END
    ) RETURNING id INTO v_inserted_installment_id;
    IF (v_item->>'installmentNumber')::integer = 1 THEN v_first_installment_id := v_inserted_installment_id; END IF;
  END LOOP;

  v_gateway := CASE WHEN p_payment_method = 'cash' THEN 'cash' ELSE 'razorpay' END;
  v_order_ref := CASE WHEN p_payment_method = 'cash' THEN 'CASH-' || upper(replace(gen_random_uuid()::text, '-', '')) ELSE p_gateway_order_id END;
  INSERT INTO public.payments(
    purpose, admission_application_id, fee_installment_id, gateway, gateway_order_id, gateway_payment_id,
    amount_paise, currency, status, signature_verified, captured_at, collected_by, receipt_note,
    registration_component_paise, installment_component_paise
  ) VALUES (
    'admission_bundle', v_application_id, v_first_installment_id, v_gateway, v_order_ref,
    CASE WHEN p_payment_method = 'razorpay' THEN p_gateway_payment_id ELSE NULL END,
    v_intent.expected_first_payment_paise, 'INR', 'captured', p_payment_method = 'razorpay', now(),
    CASE WHEN p_payment_method = 'cash' THEN p_actor_id ELSE NULL END, nullif(btrim(p_receipt_note), ''),
    v_intent.registration_fee_paise, v_intent.first_installment_paise
  );

  UPDATE private.admin_admission_intents SET status = 'completed', admission_application_id = v_application_id,
    student_id = p_student_id, enrollment_id = v_enrollment_id, completed_at = now() WHERE id = v_intent.id;
  INSERT INTO private.audit_logs(actor_id, action, entity_table, entity_id, details)
  VALUES (p_actor_id, 'admission_completed', 'public.enrollments', v_enrollment_id::text,
    jsonb_build_object('source', v_intent.source, 'rollNumber', v_roll_number, 'paymentMethod', p_payment_method, 'amountPaise', v_intent.expected_first_payment_paise));

  RETURN jsonb_build_object('success', true, 'rollNumber', v_roll_number, 'studentId', p_student_id,
    'admissionApplicationId', v_application_id, 'enrollmentId', v_enrollment_id,
    'message', 'Admission completed. Student roll number and portal account are ready.');
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_prepare_admission_intent(uuid, text, text, uuid, uuid, jsonb, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_attach_admission_order(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_admission_intent_for_payment(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_finalize_admission_intent(uuid, uuid, uuid, text, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_cancel_admission_intent(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_prepare_admission_intent(uuid, text, text, uuid, uuid, jsonb, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_attach_admission_order(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_admission_intent_for_payment(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_finalize_admission_intent(uuid, uuid, uuid, text, text, text, text, bigint, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_cancel_admission_intent(uuid, uuid) TO service_role;

COMMIT;
