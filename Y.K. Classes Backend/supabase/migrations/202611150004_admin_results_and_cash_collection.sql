-- Y.K. Classes: Admin-only ACST result access, richer result sheets and cash fee collection.
-- Additive and data-preserving. No student/application/payment rows are deleted.
BEGIN;

-- Private applicant contact details are returned only through admin-checked RPCs.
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
DECLARE v_rows jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access required.'; END IF;

  IF NOT EXISTS (SELECT 1 FROM private.acst_exam_sessions s WHERE s.id = p_session_id AND s.is_completed IS TRUE) THEN
    RAISE EXCEPTION 'Select a completed ACST session.';
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'applicationId', a.id,
    'applicationNumber', a.application_number,
    'fullName', d.full_name,
    'guardianName', COALESCE(d.guardian_name, ''),
    'studentPhone', d.phone,
    'guardianPhone', d.guardian_phone,
    'classCode', a.class_code,
    'className', cl.class_name,
    'courseId', a.course_id,
    'courseName', c.course_name,
    'testStatus', a.test_status,
    'marksObtained', r.marks_obtained,
    'totalMarks', r.total_marks,
    'percentage', r.percentage,
    'scholarshipPercentage', COALESCE(sa.discount_percentage, 0),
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
  LEFT JOIN private.scholarship_awards sa ON sa.acst_result_id = r.id
  WHERE h.session_id = p_session_id;

  RETURN jsonb_build_object('success', true, 'sessionId', p_session_id, 'applicants', v_rows);
END;
$function$;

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
    'applicationNumber', a.application_number,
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
        WHERE fp.course_id = a.course_id AND fp.academic_year_id = a.academic_year_id AND fp.is_active IS TRUE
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

CREATE OR REPLACE FUNCTION public.admin_get_acst_admission_preview(
  p_actor_id uuid,
  p_application_number text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_data jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access required.'; END IF;

  SELECT jsonb_build_object(
    'applicationId', a.id,
    'applicationNumber', a.application_number,
    'studentName', d.full_name,
    'dateOfBirth', d.date_of_birth,
    'studentEmail', d.email,
    'studentPhone', d.phone,
    'guardianName', d.guardian_name,
    'guardianPhone', d.guardian_phone,
    'guardianEmail', d.guardian_email,
    'classCode', a.class_code,
    'className', cl.class_name,
    'courseId', a.course_id,
    'courseName', c.course_name,
    'academicYearId', a.academic_year_id,
    'batchId', b.id,
    'batchName', b.batch_name,
    'batchType', b.batch_type,
    'batchStartDate', b.starts_on,
    'feePlanId', fp.id,
    'registrationFeePaise', fp.registration_fee_paise,
    'baseTuitionPaise', fp.tuition_fee_paise,
    'scholarshipPercentage', COALESCE(sa.discount_percentage, 0),
    'finalTuitionPaise', round(fp.tuition_fee_paise::numeric * (100 - COALESCE(sa.discount_percentage, 0)) / 100)::bigint,
    'marksObtained', r.marks_obtained,
    'totalMarks', r.total_marks,
    'percentage', r.percentage,
    'installments', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'installmentNumber', t.installment_number,
      'label', t.label,
      'amountPaise', round((fp.tuition_fee_paise::numeric * (100 - COALESCE(sa.discount_percentage, 0)) / 100) * t.amount_paise / NULLIF((SELECT sum(t2.amount_paise) FROM public.fee_plan_installment_templates t2 WHERE t2.fee_plan_id = fp.id), 0))::bigint,
      'daysAfterEnrollment', t.days_after_enrollment
    ) ORDER BY t.installment_number) FROM public.fee_plan_installment_templates t WHERE t.fee_plan_id = fp.id), '[]'::jsonb)
  ) INTO v_data
  FROM private.acst_applications a
  JOIN private.acst_applicant_details d ON d.application_id = a.id
  JOIN private.acst_results r ON r.application_id = a.id AND r.published_at IS NOT NULL
  JOIN public.batches b ON b.id = a.target_batch_id
  JOIN public.courses c ON c.id = a.course_id
  JOIN public.classes cl ON cl.class_code = a.class_code
  JOIN public.fee_plans fp ON fp.course_id = a.course_id AND fp.academic_year_id = a.academic_year_id AND fp.batch_type = b.batch_type AND fp.is_active IS TRUE
  LEFT JOIN private.scholarship_awards sa ON sa.acst_result_id = r.id
  WHERE upper(a.application_number) = upper(btrim(p_application_number));

  RETURN jsonb_build_object('success', true, 'found', v_data IS NOT NULL, 'applicant', v_data);
END;
$function$;

-- Remove public execution of result lookup RPCs. Admin backend calls use service_role
-- and pass the authenticated admin id to the security-definer functions.
REVOKE ALL ON FUNCTION public.get_public_acst_result_sessions() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_public_acst_result(uuid, text, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_acst_result_applicants(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_acst_result_by_application_number(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_acst_admission_preview(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_acst_result_applicants(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_acst_result_by_application_number(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_acst_admission_preview(uuid, text) TO service_role;

-- Support cash receipts without pretending they are Razorpay transactions.
DO $do$
DECLARE v_constraint record;
BEGIN
  FOR v_constraint IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%gateway%'
  LOOP
    EXECUTE format('ALTER TABLE public.payments DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
  ALTER TABLE public.payments ADD CONSTRAINT payments_gateway_check CHECK (gateway IN ('razorpay', 'cash')) NOT VALID;
END;
$do$;

ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS collected_by uuid REFERENCES public.profiles(id);
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS receipt_note text;

CREATE OR REPLACE FUNCTION public.admin_mark_installment_cash_paid(
  p_actor_id uuid,
  p_installment_id uuid,
  p_amount_paise bigint,
  p_receipt_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_installment public.fee_installments%ROWTYPE; v_reference text;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access required.'; END IF;
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN RAISE EXCEPTION 'Enter a valid cash amount.'; END IF;

  SELECT * INTO v_installment FROM public.fee_installments WHERE id = p_installment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Installment not found.'; END IF;
  IF v_installment.status::text = 'waived' THEN RAISE EXCEPTION 'A waived installment cannot receive payment.'; END IF;
  IF v_installment.due_date > (now() AT TIME ZONE 'Asia/Kolkata')::date THEN RAISE EXCEPTION 'Cash collection from Fee Management is enabled only for installments that are due.'; END IF;
  IF EXISTS (SELECT 1 FROM public.payments pending WHERE pending.fee_installment_id = v_installment.id AND pending.purpose::text = 'installment' AND pending.gateway = 'razorpay' AND pending.status::text IN ('created', 'authorized')) THEN
    RAISE EXCEPTION 'An online payment order is still open for this installment. Resolve that payment before recording cash.';
  END IF;
  IF p_amount_paise > (v_installment.amount_paise - v_installment.amount_paid_paise) THEN
    RAISE EXCEPTION 'Cash amount exceeds the remaining installment balance.';
  END IF;

  v_reference := 'CASH-' || upper(replace(gen_random_uuid()::text, '-', ''));
  UPDATE public.fee_installments
  SET amount_paid_paise = amount_paid_paise + p_amount_paise,
      status = CASE WHEN amount_paid_paise + p_amount_paise >= amount_paise THEN 'paid'::public.installment_status ELSE 'partially_paid'::public.installment_status END,
      paid_at = CASE WHEN amount_paid_paise + p_amount_paise >= amount_paise THEN now() ELSE paid_at END,
      updated_at = now()
  WHERE id = p_installment_id;

  INSERT INTO public.payments(
    purpose, fee_installment_id, gateway, gateway_order_id, amount_paise,
    currency, status, signature_verified, captured_at, collected_by, receipt_note
  ) VALUES (
    'installment', p_installment_id, 'cash', v_reference, p_amount_paise,
    'INR', 'captured', false, now(), p_actor_id, nullif(btrim(p_receipt_note), '')
  );

  RETURN jsonb_build_object('success', true, 'cashReceiptReference', v_reference,
    'installmentId', p_installment_id,
    'paidPaise', v_installment.amount_paid_paise + p_amount_paise,
    'pendingPaise', v_installment.amount_paise - v_installment.amount_paid_paise - p_amount_paise);
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_mark_installment_cash_paid(uuid, uuid, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_mark_installment_cash_paid(uuid, uuid, bigint, text) TO service_role;

COMMIT;
