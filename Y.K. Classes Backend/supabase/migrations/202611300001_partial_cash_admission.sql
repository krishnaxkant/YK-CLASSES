-- Partial Cash Admission & FK Order Fix:
-- 1. Updates foreign key on admission_applications to ON DELETE SET NULL
-- 2. Inserts public.students BEFORE public.admission_applications so enrolled_student_id FK succeeds seamlessly.
-- 3. Enables partial cash admission where remainder is assigned as pending balance to Installment 1.

BEGIN;

-- Relax payments constraint for partial cash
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
        AND registration_component_paise >= 0 AND installment_component_paise >= 0
        AND amount_paise = registration_component_paise + installment_component_paise)
    OR (purpose::text = 'promotion_registration')
  ) NOT VALID;
END;
$do$;

-- Update admission_applications FK constraint to ON DELETE SET NULL
ALTER TABLE public.admission_applications 
  DROP CONSTRAINT IF EXISTS admission_applications_enrolled_student_id_fkey;

ALTER TABLE public.admission_applications 
  ADD CONSTRAINT admission_applications_enrolled_student_id_fkey 
  FOREIGN KEY (enrolled_student_id) REFERENCES public.students(user_id) ON DELETE SET NULL;

-- Atomic Admission Finalization Function with fixed insert order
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
  v_reg_component bigint;
  v_inst1_component bigint;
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

  IF p_payment_method = 'razorpay' AND p_amount_paise IS DISTINCT FROM v_intent.expected_first_payment_paise THEN
    RAISE EXCEPTION 'Online payment received amount does not match registration fee plus first tuition installment.';
  END IF;
  IF p_payment_method = 'cash' AND (p_amount_paise <= 0 OR p_amount_paise > v_intent.expected_first_payment_paise) THEN
    RAISE EXCEPTION 'Received cash amount must be greater than zero and cannot exceed registration fee plus first tuition installment.';
  END IF;

  IF p_payment_method = 'razorpay' AND (v_intent.razorpay_order_id IS NULL OR p_gateway_order_id IS DISTINCT FROM v_intent.razorpay_order_id OR nullif(btrim(p_gateway_payment_id), '') IS NULL) THEN
    RAISE EXCEPTION 'Verified Razorpay order/payment details are required.';
  END IF;
  IF p_payment_method = 'cash' AND v_intent.razorpay_order_id IS NOT NULL THEN RAISE EXCEPTION 'This admission intent was created for online payment.'; END IF;

  -- Split paid cash: Registration fee is covered first, remainder goes to installment 1
  v_reg_component := LEAST(p_amount_paise, v_intent.registration_fee_paise);
  v_inst1_component := GREATEST(0::bigint, p_amount_paise - v_reg_component);

  v_admission_year := extract(year FROM (now() AT TIME ZONE 'Asia/Kolkata'))::smallint;
  v_roll_number := private.allocate_student_roll_number(v_admission_year, v_intent.class_code);

  -- Step 1: Insert into public.students FIRST so that foreign key checks on enrolled_student_id succeed
  INSERT INTO public.students(user_id, roll_number, admission_year, class_code, school_name)
  VALUES (p_student_id, v_roll_number, v_admission_year, v_intent.class_code, v_intent.school_name);

  -- Step 2: Private student details & login lookup
  INSERT INTO private.student_private_details(student_id, date_of_birth, student_email, student_phone, guardian_name, guardian_phone)
  VALUES (p_student_id, v_intent.date_of_birth, v_intent.student_email, v_intent.student_phone, v_intent.guardian_name, v_intent.guardian_phone);
  INSERT INTO private.student_login_lookup(student_id, roll_number, auth_email)
  VALUES (p_student_id, v_roll_number, p_auth_email);

  -- Step 3: Insert into public.admission_applications (now references existing student in public.students)
  INSERT INTO public.admission_applications(
    applicant_name, applicant_email, applicant_phone, date_of_birth, guardian_name, guardian_phone,
    school_name, class_code, course_id, fee_plan_id, registration_fee_paise, status, enrolled_student_id, acst_application_id, razorpay_order_id
  ) VALUES (
    v_intent.student_name, v_intent.student_email, v_intent.student_phone, v_intent.date_of_birth,
    v_intent.guardian_name, v_intent.guardian_phone, v_intent.school_name, v_intent.class_code,
    v_intent.course_id, v_intent.fee_plan_id, v_intent.registration_fee_paise, 'enrolled', p_student_id, v_intent.acst_application_id,
    CASE WHEN p_payment_method = 'razorpay' THEN p_gateway_order_id ELSE NULL END
  ) RETURNING id INTO v_application_id;

  -- Step 4: Insert enrollment
  INSERT INTO public.enrollments(student_id, course_id, fee_plan_id, batch_id, academic_year_id, admission_application_id, status)
  VALUES (p_student_id, v_intent.course_id, v_intent.fee_plan_id, v_intent.batch_id, v_intent.academic_year_id, v_application_id, 'active')
  RETURNING id INTO v_enrollment_id;

  -- Step 5: Insert fee summaries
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

  -- Step 6: Insert fee installments with partial payment allocation
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_intent.installment_schedule) LOOP
    v_amount := (v_item->>'amountPaise')::bigint;
    v_due_date := (v_item->>'dueDate')::date;

    INSERT INTO public.fee_installments(
      enrollment_id, installment_number, label, amount_paise, amount_paid_paise, due_date, status, paid_at
    ) VALUES (
      v_enrollment_id, (v_item->>'installmentNumber')::smallint, v_item->>'label', v_amount,
      CASE WHEN (v_item->>'installmentNumber')::integer = 1 THEN v_inst1_component ELSE 0 END,
      v_due_date,
      CASE 
        WHEN (v_item->>'installmentNumber')::integer = 1 THEN 
          CASE 
            WHEN v_inst1_component >= v_amount THEN 'paid'::public.installment_status 
            WHEN v_inst1_component > 0 THEN 'partially_paid'::public.installment_status 
            ELSE 'pending'::public.installment_status 
          END
        ELSE 'pending'::public.installment_status 
      END,
      CASE WHEN (v_item->>'installmentNumber')::integer = 1 AND v_inst1_component >= v_amount THEN now() ELSE NULL END
    ) RETURNING id INTO v_inserted_installment_id;
    IF (v_item->>'installmentNumber')::integer = 1 THEN v_first_installment_id := v_inserted_installment_id; END IF;
  END LOOP;

  -- Step 7: Record payment bundle
  v_gateway := CASE WHEN p_payment_method = 'cash' THEN 'cash' ELSE 'razorpay' END;
  v_order_ref := CASE WHEN p_payment_method = 'cash' THEN 'CASH-' || upper(replace(gen_random_uuid()::text, '-', '')) ELSE p_gateway_order_id END;
  INSERT INTO public.payments(
    purpose, admission_application_id, fee_installment_id, gateway, gateway_order_id, gateway_payment_id,
    amount_paise, currency, status, signature_verified, captured_at, collected_by, receipt_note,
    registration_component_paise, installment_component_paise
  ) VALUES (
    'admission_bundle', v_application_id, v_first_installment_id, v_gateway, v_order_ref,
    CASE WHEN p_payment_method = 'razorpay' THEN p_gateway_payment_id ELSE NULL END,
    p_amount_paise, 'INR', 'captured', p_payment_method = 'razorpay', now(),
    CASE WHEN p_payment_method = 'cash' THEN p_actor_id ELSE NULL END, nullif(btrim(p_receipt_note), ''),
    v_reg_component, v_inst1_component
  );

  -- Step 8: Update intent to completed
  UPDATE private.admin_admission_intents SET status = 'completed', admission_application_id = v_application_id,
    student_id = p_student_id, enrollment_id = v_enrollment_id, completed_at = now() WHERE id = v_intent.id;
  INSERT INTO private.audit_logs(actor_id, action, entity_table, entity_id, details)
  VALUES (p_actor_id, 'admission_completed', 'public.enrollments', v_enrollment_id::text,
    jsonb_build_object(
      'source', v_intent.source,
      'rollNumber', v_roll_number,
      'paymentMethod', p_payment_method,
      'amountPaise', p_amount_paise,
      'registrationComponentPaise', v_reg_component,
      'installment1ComponentPaise', v_inst1_component
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'rollNumber', v_roll_number,
    'studentId', p_student_id,
    'admissionApplicationId', v_application_id,
    'enrollmentId', v_enrollment_id,
    'amountPaidPaise', p_amount_paise,
    'firstInstallmentPendingPaise', GREATEST(0::bigint, v_intent.first_installment_paise - v_inst1_component),
    'registrationPendingPaise', GREATEST(0::bigint, v_intent.registration_fee_paise - v_reg_component),
    'message', 'Admission completed. Student roll number and portal account are ready.'
  );
END;
$function$;

-- Update create_fee_receipt_for_payment to accurately classify Registration Fee receipts
CREATE OR REPLACE FUNCTION public.create_fee_receipt_for_payment(p_payment_id uuid, p_queue_email boolean DEFAULT true)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_enrollment record;
  v_installment_number smallint;
  v_installment_label text;
  v_enrollment_id uuid;
  v_receipt_id uuid;
  v_receipt_number text;
  v_recipients text[];
  v_year text;
  v_registration_component bigint := 0;
  v_installment_component bigint := 0;
BEGIN
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_payment.status::text <> 'captured' THEN RETURN NULL; END IF;

  IF v_payment.enrollment_id IS NOT NULL THEN
    v_enrollment_id := v_payment.enrollment_id;
  ELSIF v_payment.fee_installment_id IS NOT NULL THEN
    SELECT enrollment_id INTO v_enrollment_id FROM public.fee_installments WHERE id = v_payment.fee_installment_id;
  ELSIF v_payment.admission_application_id IS NOT NULL THEN
    SELECT id INTO v_enrollment_id FROM public.enrollments WHERE admission_application_id = v_payment.admission_application_id;
  END IF;
  IF v_enrollment_id IS NULL THEN RETURN NULL; END IF;

  SELECT e.id, e.student_id, e.course_id, e.batch_id, e.academic_year_id,
         c.class_code, cl.class_name, c.course_name, b.batch_name, ay.label AS academic_year_label,
         p.full_name AS student_name, s.roll_number, d.student_email, d.guardian_name, d.guardian_email
    INTO v_enrollment
  FROM public.enrollments e
  JOIN public.courses c ON c.id = e.course_id
  JOIN public.classes cl ON cl.class_code = c.class_code
  JOIN public.profiles p ON p.id = e.student_id
  JOIN public.students s ON s.user_id = e.student_id
  LEFT JOIN public.batches b ON b.id = e.batch_id
  LEFT JOIN public.academic_years ay ON ay.id = e.academic_year_id
  LEFT JOIN private.student_private_details d ON d.student_id = e.student_id
  WHERE e.id = v_enrollment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF v_payment.purpose::text IN ('registration', 'promotion_registration') THEN
    v_registration_component := v_payment.amount_paise;
    v_installment_label := 'Registration Fee';
    v_installment_number := NULL;
  ELSIF v_payment.purpose::text = 'admission_bundle' THEN
    v_registration_component := v_payment.registration_component_paise;
    v_installment_component := v_payment.installment_component_paise;
    IF v_registration_component > 0 AND v_installment_component = 0 THEN
      v_installment_label := 'Registration Fee';
      v_installment_number := NULL;
    ELSIF v_registration_component > 0 AND v_installment_component > 0 THEN
      v_installment_label := 'Registration Fee + Installment 1';
      v_installment_number := 1;
    ELSE
      v_installment_label := 'Installment 1';
      v_installment_number := 1;
    END IF;
  ELSIF v_payment.purpose::text = 'installment' THEN
    v_installment_component := v_payment.amount_paise;
    IF v_payment.fee_installment_id IS NOT NULL THEN
      SELECT installment_number, label INTO v_installment_number, v_installment_label
      FROM public.fee_installments WHERE id = v_payment.fee_installment_id;
    END IF;
  ELSE
    IF v_payment.fee_installment_id IS NOT NULL THEN
      SELECT installment_number, label INTO v_installment_number, v_installment_label
      FROM public.fee_installments WHERE id = v_payment.fee_installment_id;
    ELSIF v_payment.registration_component_paise > 0 THEN
      v_installment_label := 'Registration Fee';
    END IF;
  END IF;

  v_year := to_char(coalesce(v_payment.captured_at, now()) AT TIME ZONE 'Asia/Kolkata', 'YYYY');
  v_receipt_number := 'YK/FEE/' || v_year || '/' || lpad(nextval('public.fee_receipt_number_seq')::text, 7, '0');
  INSERT INTO public.fee_receipts(
    receipt_number, payment_id, student_id, enrollment_id, fee_installment_id,
    payment_purpose, payment_method, amount_paise, registration_component_paise,
    installment_component_paise, receipt_date, original_class_code, original_class_name,
    course_name, batch_name, academic_year_label, installment_number, installment_label,
    student_name, roll_number, student_email, guardian_name, guardian_email, gateway_order_id,
    gateway_payment_id, receipt_note
  ) VALUES (
    v_receipt_number, v_payment.id, v_enrollment.student_id, v_enrollment.id, v_payment.fee_installment_id,
    v_payment.purpose::text, CASE WHEN v_payment.gateway = 'cash' THEN 'cash' ELSE 'online' END,
    v_payment.amount_paise, v_registration_component, v_installment_component,
    coalesce(v_payment.captured_at, now()), v_enrollment.class_code, v_enrollment.class_name,
    v_enrollment.course_name, v_enrollment.batch_name, v_enrollment.academic_year_label,
    v_installment_number, v_installment_label, coalesce(nullif(v_enrollment.student_name, ''), 'Student'),
    v_enrollment.roll_number, v_enrollment.student_email, v_enrollment.guardian_name, v_enrollment.guardian_email,
    v_payment.gateway_order_id, v_payment.gateway_payment_id, v_payment.receipt_note
  ) ON CONFLICT (payment_id) DO NOTHING RETURNING id INTO v_receipt_id;

  IF v_receipt_id IS NULL THEN
    SELECT id INTO v_receipt_id FROM public.fee_receipts WHERE payment_id = v_payment.id;
  END IF;
  SELECT coalesce(array_agg(DISTINCT lower(btrim(email))), '{}') INTO v_recipients
  FROM unnest(ARRAY[v_enrollment.student_email, v_enrollment.guardian_email]) AS recipients(email)
  WHERE email IS NOT NULL AND btrim(email) <> '';
  IF p_queue_email IS TRUE AND coalesce(array_length(v_recipients, 1), 0) > 0 THEN
    INSERT INTO public.fee_receipt_email_outbox(receipt_id, recipients)
    VALUES (v_receipt_id, v_recipients)
    ON CONFLICT (receipt_id) DO NOTHING;
  END IF;
  RETURN v_receipt_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_fee_receipt_for_payment(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_fee_receipt_for_payment(uuid, boolean) TO service_role;

COMMIT;
