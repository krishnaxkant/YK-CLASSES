-- Y.K. Classes admission repair (15 Nov 2026)
-- Safe, forward-only: preserves existing prepared intents and all student/payment/history records.
BEGIN;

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

  -- Serialize attempts for the same student identity before checking the active-intent index.
  PERFORM pg_advisory_xact_lock(hashtextextended(lower(v_email) || '|' || v_dob::text, 0));
  SELECT * INTO v_existing
  FROM private.admin_admission_intents
  WHERE lower(student_email) = lower(v_email)
    AND date_of_birth = v_dob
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
  INSERT INTO public.students(user_id, roll_number, admission_year, class_code, school_name)
  VALUES (p_student_id, v_roll_number, v_admission_year, v_intent.class_code, v_intent.school_name);
  INSERT INTO private.student_private_details(student_id, date_of_birth, student_email, student_phone, guardian_name, guardian_phone)
  VALUES (p_student_id, v_intent.date_of_birth, v_intent.student_email, v_intent.student_phone, v_intent.guardian_name, v_intent.guardian_phone);
  INSERT INTO private.student_login_lookup(student_id, roll_number, auth_email)
  VALUES (p_student_id, v_roll_number, p_auth_email);

  INSERT INTO public.admission_applications(
    applicant_name, applicant_email, applicant_phone, date_of_birth, guardian_name, guardian_phone,
    school_name, class_code, course_id, fee_plan_id, registration_fee_paise, status, enrolled_student_id, acst_application_id, razorpay_order_id
  ) VALUES (
    v_intent.student_name, v_intent.student_email, v_intent.student_phone, v_intent.date_of_birth,
    v_intent.guardian_name, v_intent.guardian_phone, v_intent.school_name, v_intent.class_code,
    v_intent.course_id, v_intent.fee_plan_id, v_intent.registration_fee_paise, 'enrolled', p_student_id, v_intent.acst_application_id,
    CASE WHEN p_payment_method = 'razorpay' THEN p_gateway_order_id ELSE NULL END
  ) RETURNING id INTO v_application_id;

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

-- Refresh PostgREST's function signature cache after replacing the RPC definitions.
NOTIFY pgrst, 'reload schema';

COMMIT;
