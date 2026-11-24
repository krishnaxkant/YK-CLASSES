-- Phase 3: explicitly confirmed student promotion, new enrollment and fee-plan snapshot.
BEGIN;

ALTER TABLE public.student_promotion_requests
  ADD COLUMN IF NOT EXISTS completed_enrollment_id uuid REFERENCES public.enrollments(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz;

ALTER TABLE public.enrollments
  ADD COLUMN IF NOT EXISTS enrollment_source text NOT NULL DEFAULT 'admission';
DO $$ BEGIN
  ALTER TABLE public.enrollments ADD CONSTRAINT enrollments_enrollment_source_check
    CHECK (enrollment_source IN ('admission', 'promotion'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS enrollment_id uuid REFERENCES public.enrollments(id) ON DELETE RESTRICT;

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%purpose%'
  LOOP
    EXECUTE format('ALTER TABLE public.payments DROP CONSTRAINT %I', c.conname);
  END LOOP;
  ALTER TABLE public.payments ADD CONSTRAINT payments_purpose_reference_check CHECK (
    (purpose::text = 'registration' AND admission_application_id IS NOT NULL AND fee_installment_id IS NULL AND enrollment_id IS NULL)
    OR (purpose::text = 'installment' AND admission_application_id IS NULL AND fee_installment_id IS NOT NULL AND enrollment_id IS NULL)
    OR (purpose::text = 'admission_bundle' AND admission_application_id IS NOT NULL AND fee_installment_id IS NOT NULL AND enrollment_id IS NULL
        AND registration_component_paise >= 0 AND installment_component_paise > 0
        AND amount_paise = registration_component_paise + installment_component_paise)
    OR (purpose::text = 'promotion_registration' AND admission_application_id IS NULL AND fee_installment_id IS NULL
        AND enrollment_id IS NOT NULL AND amount_paise > 0
        AND registration_component_paise = amount_paise AND installment_component_paise = 0)
  ) NOT VALID;
END $$;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_purpose_reference_check;
CREATE INDEX IF NOT EXISTS payments_enrollment_purpose_created_idx
  ON public.payments(enrollment_id, purpose, created_at DESC)
  WHERE enrollment_id IS NOT NULL;

-- Extend the immutable lifecycle audit vocabulary without changing existing rows.
ALTER TABLE public.student_lifecycle_events DROP CONSTRAINT IF EXISTS student_lifecycle_events_event_type_check;
ALTER TABLE public.student_lifecycle_events ADD CONSTRAINT student_lifecycle_events_event_type_check
  CHECK (event_type IN ('withdrawn', 'portal_closed', 'promotion_requested', 'promotion_approved', 'promotion_rejected', 'promotion_completed'));

-- Include registration-fee balances as well as installment balances when deciding
-- whether a withdrawn student's fee-only portal can be closed.
CREATE OR REPLACE FUNCTION public.admin_withdraw_student(
  p_actor_id uuid,
  p_student_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_student public.students%ROWTYPE;
  v_installment_outstanding bigint;
  v_registration_outstanding bigint;
  v_outstanding bigint;
  v_mode text;
  v_now timestamptz := now();
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access is required.'; END IF;
  IF nullif(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION 'A withdrawal reason is required.'; END IF;
  SELECT * INTO v_student FROM public.students WHERE user_id = p_student_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Student not found.'; END IF;
  IF v_student.portal_access_mode = 'closed' THEN RAISE EXCEPTION 'Student portal access is already closed.'; END IF;

  SELECT coalesce(sum(greatest(fi.amount_paise - fi.amount_paid_paise, 0)), 0)::bigint
    INTO v_installment_outstanding
  FROM public.enrollments e JOIN public.fee_installments fi ON fi.enrollment_id = e.id
  WHERE e.student_id = p_student_id;

  SELECT coalesce(sum(greatest(efs.registration_fee_paise - coalesce(paid.amount_paise, 0), 0)), 0)::bigint
    INTO v_registration_outstanding
  FROM public.enrollments e
  JOIN public.enrollment_fee_summaries efs ON efs.enrollment_id = e.id
  LEFT JOIN LATERAL (
    SELECT coalesce(sum(CASE
      WHEN p.purpose::text = 'promotion_registration' THEN p.amount_paise
      WHEN p.purpose::text = 'admission_bundle' THEN p.registration_component_paise
      WHEN p.purpose::text = 'registration' THEN p.amount_paise
      ELSE 0 END), 0)::bigint AS amount_paise
    FROM public.payments p
    WHERE p.status = 'captured'
      AND ((p.purpose::text = 'promotion_registration' AND p.enrollment_id = e.id)
        OR (p.admission_application_id = e.admission_application_id AND p.purpose::text IN ('registration', 'admission_bundle')))
  ) paid ON true
  WHERE e.student_id = p_student_id;

  v_outstanding := v_installment_outstanding + v_registration_outstanding;
  v_mode := CASE WHEN v_outstanding > 0 THEN 'fees_only' ELSE 'closed' END;
  UPDATE public.enrollments SET status = 'withdrawn', updated_at = v_now
  WHERE student_id = p_student_id AND status = 'active';
  UPDATE public.students SET portal_access_mode = v_mode, withdrawn_at = v_now,
    withdrawal_reason = left(btrim(p_reason), 500),
    closed_at = CASE WHEN v_mode = 'closed' THEN v_now ELSE NULL END,
    is_active = (v_mode <> 'closed'), updated_at = v_now
  WHERE user_id = p_student_id;
  UPDATE public.profiles SET is_active = (v_mode <> 'closed'), updated_at = v_now WHERE id = p_student_id;
  INSERT INTO public.student_lifecycle_events(student_id, event_type, actor_user_id, details)
  VALUES (p_student_id, 'withdrawn', p_actor_id, jsonb_build_object(
    'reason', left(btrim(p_reason), 500), 'outstanding_paise', v_outstanding,
    'installment_outstanding_paise', v_installment_outstanding,
    'registration_outstanding_paise', v_registration_outstanding, 'portal_access_mode', v_mode
  ));
  RETURN jsonb_build_object('success', true, 'portalAccessMode', v_mode, 'outstandingPaise', v_outstanding,
    'message', CASE WHEN v_mode = 'fees_only'
      THEN 'Student withdrawn. Historical dues are preserved and portal access is now limited to Fees.'
      ELSE 'Student withdrawn. No outstanding fee balance remains, so portal login is closed.' END);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_complete_student_promotion(
  p_actor_id uuid,
  p_request_id uuid,
  p_batch_id uuid,
  p_fee_plan_id uuid,
  p_scholarship_percentage numeric DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_request public.student_promotion_requests%ROWTYPE;
  v_student public.students%ROWTYPE;
  v_course record;
  v_batch record;
  v_fee_plan record;
  v_template_count integer;
  v_template_total bigint;
  v_template_min integer;
  v_template_max integer;
  v_discount bigint;
  v_final bigint;
  v_allocated bigint := 0;
  v_amount bigint;
  v_item record;
  v_enrollment_id uuid;
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_old_enrollment_count integer := 0;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access is required.'; END IF;
  IF p_scholarship_percentage IS NULL OR p_scholarship_percentage < 0 OR p_scholarship_percentage > 100 THEN
    RAISE EXCEPTION 'Scholarship percentage must be between 0 and 100.';
  END IF;

  SELECT * INTO v_request FROM public.student_promotion_requests
  WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Promotion recommendation was not found.'; END IF;
  IF v_request.status <> 'approved' THEN RAISE EXCEPTION 'Only an approved promotion recommendation can be completed.'; END IF;
  IF NOT ((v_request.from_class_code = '08' AND v_request.to_class_code = '09')
       OR (v_request.from_class_code = '09' AND v_request.to_class_code = '10')
       OR (v_request.from_class_code = '10' AND v_request.to_class_code = '11')
       OR (v_request.from_class_code = '11' AND v_request.to_class_code = '12')
       OR (v_request.from_class_code = '12' AND v_request.to_class_code = 'DR')
       OR (v_request.from_class_code = 'DR' AND v_request.to_class_code = 'DR')) THEN
    RAISE EXCEPTION 'This class transition is not part of the institute promotion path.';
  END IF;
  IF v_request.completed_enrollment_id IS NOT NULL THEN RAISE EXCEPTION 'This promotion has already been completed.'; END IF;

  SELECT * INTO v_student FROM public.students WHERE user_id = v_request.student_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Student record was not found.'; END IF;
  IF v_student.is_active IS NOT TRUE OR v_student.portal_access_mode <> 'active' THEN
    RAISE EXCEPTION 'Student is not currently eligible for promotion.';
  END IF;
  IF v_student.class_code <> v_request.from_class_code THEN RAISE EXCEPTION 'Student class changed after this recommendation was created. Refresh and create a new recommendation.'; END IF;

  SELECT b.id, b.course_id, b.academic_year_id, b.batch_type, b.batch_name, c.class_code
    INTO v_batch
  FROM public.batches b JOIN public.courses c ON c.id = b.course_id
  WHERE b.id = p_batch_id AND b.is_active IS TRUE AND c.is_active IS TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Select an active batch belonging to the recommended next class.'; END IF;
  IF v_batch.class_code <> v_request.to_class_code THEN
    RAISE EXCEPTION 'Select an active batch belonging to the recommended next class.';
  END IF;
  SELECT id, registration_fee_paise, tuition_fee_paise
    INTO v_fee_plan
  FROM public.fee_plans
  WHERE id = p_fee_plan_id AND course_id = v_batch.course_id
    AND academic_year_id = v_batch.academic_year_id
    AND batch_type = v_batch.batch_type AND is_active IS TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Selected fee plan does not match the selected course, academic year and batch type.'; END IF;

  SELECT count(*)::integer, coalesce(sum(amount_paise), 0)::bigint,
         min(installment_number)::integer, max(installment_number)::integer
    INTO v_template_count, v_template_total, v_template_min, v_template_max
  FROM public.fee_plan_installment_templates WHERE fee_plan_id = p_fee_plan_id;
  IF v_template_count <> 3 OR v_template_min <> 1 OR v_template_max <> 3 OR v_template_total <= 0 THEN
    RAISE EXCEPTION 'The selected fee plan must contain three positive installment templates numbered 1, 2 and 3.';
  END IF;
  v_discount := round(v_fee_plan.tuition_fee_paise::numeric * p_scholarship_percentage / 100)::bigint;
  v_final := v_fee_plan.tuition_fee_paise - v_discount;
  IF v_final <= 0 THEN RAISE EXCEPTION 'The scholarship leaves no payable tuition amount. Choose a lower scholarship percentage.'; END IF;

  -- Close the prior active enrollment, but deliberately keep all its fee rows and payments.
  UPDATE public.enrollments SET status = 'completed', updated_at = now()
  WHERE student_id = v_student.user_id AND status = 'active';
  GET DIAGNOSTICS v_old_enrollment_count = ROW_COUNT;
  IF v_old_enrollment_count > 1 THEN RAISE EXCEPTION 'Multiple active enrollments were found; resolve the data conflict before promotion.'; END IF;

  INSERT INTO public.enrollments(student_id, course_id, fee_plan_id, batch_id, academic_year_id, status, enrollment_source)
  VALUES (v_student.user_id, v_batch.course_id, p_fee_plan_id, p_batch_id, v_batch.academic_year_id, 'active', 'promotion')
  RETURNING id INTO v_enrollment_id;

  INSERT INTO public.enrollment_fee_summaries(
    enrollment_id, scholarship_award_id, acst_score_percentage, base_tuition_paise,
    discount_percentage, discount_amount_paise, final_tuition_paise, registration_fee_paise,
    total_payable_paise, discount_source, manual_scholarship_granted_by
  ) VALUES (
    v_enrollment_id, NULL, NULL, v_fee_plan.tuition_fee_paise,
    p_scholarship_percentage, v_discount, v_final, v_fee_plan.registration_fee_paise,
    v_final + v_fee_plan.registration_fee_paise,
    CASE WHEN p_scholarship_percentage > 0 THEN 'admin_manual' ELSE 'none' END,
    CASE WHEN p_scholarship_percentage > 0 THEN p_actor_id ELSE NULL END
  );

  FOR v_item IN
    SELECT t.*, row_number() OVER (ORDER BY t.installment_number) AS row_num,
           count(*) OVER () AS row_count
    FROM public.fee_plan_installment_templates t
    WHERE t.fee_plan_id = p_fee_plan_id ORDER BY t.installment_number
  LOOP
    IF v_item.row_num = v_item.row_count THEN
      v_amount := v_final - v_allocated;
    ELSE
      v_amount := round(v_final::numeric * v_item.amount_paise / v_template_total)::bigint;
      v_allocated := v_allocated + v_amount;
    END IF;
    IF v_amount <= 0 THEN RAISE EXCEPTION 'The selected scholarship creates a zero-value installment. Reduce the scholarship.'; END IF;
    INSERT INTO public.fee_installments(enrollment_id, installment_number, label, amount_paise, due_date, status)
    VALUES (v_enrollment_id, v_item.installment_number, v_item.label, v_amount,
      v_today + v_item.days_after_enrollment, 'pending');
  END LOOP;

  UPDATE public.students SET class_code = v_request.to_class_code, updated_at = now()
  WHERE user_id = v_student.user_id;
  UPDATE public.student_promotion_requests SET completed_enrollment_id = v_enrollment_id, completed_at = now()
  WHERE id = v_request.id;
  INSERT INTO public.student_lifecycle_events(student_id, event_type, actor_user_id, details)
  VALUES (v_student.user_id, 'promotion_completed', p_actor_id, jsonb_build_object(
    'request_id', v_request.id, 'old_class_code', v_request.from_class_code,
    'new_class_code', v_request.to_class_code, 'new_enrollment_id', v_enrollment_id,
    'fee_plan_id', p_fee_plan_id, 'batch_id', p_batch_id,
    'previous_active_enrollments_completed', v_old_enrollment_count
  ));

  RETURN jsonb_build_object('success', true, 'enrollmentId', v_enrollment_id,
    'classCode', v_request.to_class_code, 'registrationFeePaise', v_fee_plan.registration_fee_paise,
    'tuitionFeePaise', v_final, 'message', 'Promotion completed. The previous session and its outstanding installments remain preserved; a new enrollment and fee schedule have been created.');
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_complete_student_promotion(uuid, uuid, uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_complete_student_promotion(uuid, uuid, uuid, uuid, numeric) TO service_role;

CREATE OR REPLACE FUNCTION public.api_complete_student_promotion_registration_payment(
  p_student_id uuid,
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_payment_amount_paise bigint,
  p_payment_created_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_payment public.payments%ROWTYPE;
BEGIN
  SELECT * INTO v_payment FROM public.payments
  WHERE gateway_order_id = p_razorpay_order_id AND purpose::text = 'promotion_registration'
    AND enrollment_id IN (SELECT id FROM public.enrollments WHERE student_id = p_student_id AND enrollment_source = 'promotion')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Registration-fee payment order was not found for this student.'; END IF;
  IF v_payment.status = 'captured' THEN
    IF v_payment.gateway_payment_id = p_razorpay_payment_id THEN RETURN jsonb_build_object('success', true, 'alreadyRecorded', true); END IF;
    RAISE EXCEPTION 'This registration-fee order has already been captured.';
  END IF;
  IF v_payment.status NOT IN ('created', 'authorized') OR v_payment.amount_paise <> p_payment_amount_paise
     OR v_payment.gateway <> 'razorpay' THEN
    RAISE EXCEPTION 'Payment amount or order status does not match the outstanding registration fee.';
  END IF;
  UPDATE public.payments SET status = 'captured', gateway_payment_id = p_razorpay_payment_id,
    signature_verified = true, captured_at = p_payment_created_at, updated_at = now()
  WHERE id = v_payment.id;
  RETURN jsonb_build_object('success', true, 'alreadyRecorded', false);
END;
$function$;
REVOKE ALL ON FUNCTION public.api_complete_student_promotion_registration_payment(uuid, text, text, bigint, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_complete_student_promotion_registration_payment(uuid, text, text, bigint, timestamptz) TO service_role;

COMMIT;
