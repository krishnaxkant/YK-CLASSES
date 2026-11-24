-- Phase 4: immutable payment receipts, email outbox, and atomic multi-installment cash collection.
BEGIN;

-- Keep the guardian email in the server-only student contact table for receipt delivery.
ALTER TABLE private.student_private_details ADD COLUMN IF NOT EXISTS guardian_email text;
UPDATE private.student_private_details d
SET guardian_email = source.guardian_email
FROM (
  SELECT ai.student_id, ad.guardian_email
  FROM private.admin_admission_intents ai
  JOIN private.acst_applicant_details ad ON ad.application_id = ai.acst_application_id
  WHERE ai.status = 'completed' AND ai.student_id IS NOT NULL AND ad.guardian_email IS NOT NULL
) source
WHERE d.student_id = source.student_id AND d.guardian_email IS NULL;

CREATE OR REPLACE FUNCTION private.sync_student_guardian_email_from_acst_admission()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_guardian_email text;
BEGIN
  IF NEW.student_id IS NULL OR NEW.acst_application_id IS NULL OR NEW.status <> 'completed' THEN RETURN NEW; END IF;
  SELECT lower(btrim(ad.guardian_email)) INTO v_guardian_email
  FROM private.acst_applicant_details ad
  WHERE ad.application_id = NEW.acst_application_id;
  IF v_guardian_email IS NOT NULL AND v_guardian_email <> '' THEN
    UPDATE private.student_private_details SET guardian_email = v_guardian_email, updated_at = now()
    WHERE student_id = NEW.student_id;
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_sync_student_guardian_email_from_acst_admission ON private.admin_admission_intents;
CREATE TRIGGER trg_sync_student_guardian_email_from_acst_admission
AFTER INSERT OR UPDATE OF student_id, acst_application_id, status ON private.admin_admission_intents
FOR EACH ROW EXECUTE FUNCTION private.sync_student_guardian_email_from_acst_admission();

CREATE SEQUENCE IF NOT EXISTS public.fee_receipt_number_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.fee_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_number text NOT NULL UNIQUE,
  payment_id uuid NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  enrollment_id uuid NOT NULL REFERENCES public.enrollments(id) ON DELETE RESTRICT,
  fee_installment_id uuid REFERENCES public.fee_installments(id) ON DELETE RESTRICT,
  payment_purpose text NOT NULL,
  payment_method text NOT NULL CHECK (payment_method IN ('online', 'cash')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  registration_component_paise bigint NOT NULL DEFAULT 0 CHECK (registration_component_paise >= 0),
  installment_component_paise bigint NOT NULL DEFAULT 0 CHECK (installment_component_paise >= 0),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  receipt_date timestamptz NOT NULL,
  original_class_code text NOT NULL,
  original_class_name text NOT NULL,
  course_name text NOT NULL,
  batch_name text,
  academic_year_label text,
  installment_number smallint,
  installment_label text,
  student_name text NOT NULL,
  roll_number text NOT NULL,
  student_email text,
  guardian_name text,
  guardian_email text,
  gateway_order_id text NOT NULL,
  gateway_payment_id text,
  receipt_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (amount_paise = registration_component_paise + installment_component_paise)
);
CREATE INDEX IF NOT EXISTS fee_receipts_receipt_date_idx ON public.fee_receipts(receipt_date DESC);
CREATE INDEX IF NOT EXISTS fee_receipts_student_date_idx ON public.fee_receipts(student_id, receipt_date DESC);
ALTER TABLE public.fee_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fee_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.fee_receipts TO service_role;

CREATE TABLE IF NOT EXISTS public.fee_receipt_email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id uuid NOT NULL UNIQUE REFERENCES public.fee_receipts(id) ON DELETE RESTRICT,
  recipients text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS fee_receipt_email_outbox_pending_idx
  ON public.fee_receipt_email_outbox(status, created_at)
  WHERE status IN ('pending', 'failed');
ALTER TABLE public.fee_receipt_email_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fee_receipt_email_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.fee_receipt_email_outbox TO service_role;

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

  IF v_payment.fee_installment_id IS NOT NULL THEN
    SELECT installment_number, label INTO v_installment_number, v_installment_label
    FROM public.fee_installments WHERE id = v_payment.fee_installment_id;
  ELSIF v_payment.purpose::text IN ('registration', 'promotion_registration') THEN
    v_installment_label := 'Registration fee';
  END IF;

  IF v_payment.purpose::text IN ('registration', 'promotion_registration') THEN
    v_registration_component := v_payment.amount_paise;
  ELSIF v_payment.purpose::text = 'admission_bundle' THEN
    v_registration_component := v_payment.registration_component_paise;
    v_installment_component := v_payment.installment_component_paise;
  ELSIF v_payment.purpose::text = 'installment' THEN
    v_installment_component := v_payment.amount_paise;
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

CREATE OR REPLACE FUNCTION public.trg_create_fee_receipt_for_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.status::text = 'captured' THEN
    IF TG_OP = 'INSERT' THEN
      PERFORM public.create_fee_receipt_for_payment(NEW.id);
    ELSIF OLD.status::text IS DISTINCT FROM NEW.status::text THEN
      PERFORM public.create_fee_receipt_for_payment(NEW.id);
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_create_fee_receipt_after_capture ON public.payments;
CREATE TRIGGER trg_create_fee_receipt_after_capture
AFTER INSERT OR UPDATE OF status ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.trg_create_fee_receipt_for_payment();

-- Backfill receipts for historical captured transactions. payment_id uniqueness prevents duplicates.
DO $backfill$
DECLARE v_payment_id uuid;
BEGIN
  FOR v_payment_id IN SELECT id FROM public.payments WHERE status::text = 'captured' ORDER BY captured_at NULLS FIRST, created_at LOOP
    PERFORM public.create_fee_receipt_for_payment(v_payment_id, false);
  END LOOP;
END;
$backfill$;

CREATE OR REPLACE FUNCTION public.service_claim_fee_receipt_emails(p_limit integer DEFAULT 10)
RETURNS TABLE(outbox_id uuid, receipt_id uuid, recipients text[], receipt_payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT o.id FROM public.fee_receipt_email_outbox o
    WHERE o.status IN ('pending', 'failed') AND o.attempts < 5
    ORDER BY o.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT greatest(1, least(coalesce(p_limit, 10), 25))
  ), claimed AS (
    UPDATE public.fee_receipt_email_outbox o
    SET status = 'processing', attempts = attempts + 1, updated_at = now()
    FROM candidates c WHERE o.id = c.id
    RETURNING o.id, o.receipt_id, o.recipients
  )
  SELECT c.id, c.receipt_id, c.recipients, to_jsonb(r)
  FROM claimed c JOIN public.fee_receipts r ON r.id = c.receipt_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_claim_fee_receipt_emails(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_claim_fee_receipt_emails(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.service_complete_fee_receipt_email(
  p_outbox_id uuid,
  p_success boolean,
  p_error text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.fee_receipt_email_outbox
  SET status = CASE WHEN p_success THEN 'sent' ELSE 'failed' END,
      last_error = CASE WHEN p_success THEN NULL ELSE left(coalesce(p_error, 'Email delivery failed.'), 1000) END,
      sent_at = CASE WHEN p_success THEN now() ELSE sent_at END,
      updated_at = now()
  WHERE id = p_outbox_id AND status = 'processing';
  RETURN FOUND;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_complete_fee_receipt_email(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_complete_fee_receipt_email(uuid, boolean, text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_record_student_cash_payments(
  p_actor_id uuid,
  p_student_id uuid,
  p_payments jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_item jsonb;
  v_installment_id uuid;
  v_amount bigint;
  v_student_id uuid;
  v_installment public.fee_installments%ROWTYPE;
  v_reference text;
  v_result jsonb;
  v_results jsonb := '[]'::jsonb;
  v_count integer;
  v_distinct_count integer;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  IF p_student_id IS NULL OR jsonb_typeof(p_payments) <> 'array' THEN RAISE EXCEPTION 'Select one or more installment payments.'; END IF;
  SELECT count(*), count(DISTINCT value->>'installmentId') INTO v_count, v_distinct_count FROM jsonb_array_elements(p_payments);
  IF v_count < 1 OR v_count > 20 OR v_count <> v_distinct_count THEN RAISE EXCEPTION 'Select between 1 and 20 different installments.'; END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_payments) LOOP
    BEGIN v_installment_id := (v_item->>'installmentId')::uuid;
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Invalid installment selection.'; END;
    BEGIN v_amount := (v_item->>'amountPaise')::bigint;
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Invalid cash amount.'; END;
    SELECT fi.* INTO v_installment
    FROM public.fee_installments fi JOIN public.enrollments e ON e.id = fi.enrollment_id
    WHERE fi.id = v_installment_id AND e.student_id = p_student_id
    FOR UPDATE OF fi;
    IF NOT FOUND THEN RAISE EXCEPTION 'An installment does not belong to the selected student.'; END IF;
    IF v_installment.status::text = 'waived' THEN RAISE EXCEPTION 'A waived installment cannot receive payment.'; END IF;
    IF v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'Enter a valid positive cash amount.'; END IF;
    IF EXISTS (SELECT 1 FROM public.payments pending WHERE pending.fee_installment_id = v_installment.id AND pending.purpose::text = 'installment' AND pending.gateway = 'razorpay' AND pending.status::text IN ('created', 'authorized')) THEN
      RAISE EXCEPTION 'An online payment order is still open for an installment. Resolve that payment before recording cash.';
    END IF;
    IF v_amount > (v_installment.amount_paise - v_installment.amount_paid_paise) THEN RAISE EXCEPTION 'Cash amount exceeds the remaining balance for an installment.'; END IF;
    v_reference := 'CASH-' || upper(replace(gen_random_uuid()::text, '-', ''));
    UPDATE public.fee_installments
    SET amount_paid_paise = amount_paid_paise + v_amount,
        status = CASE WHEN amount_paid_paise + v_amount >= amount_paise THEN 'paid'::public.installment_status ELSE 'partially_paid'::public.installment_status END,
        paid_at = CASE WHEN amount_paid_paise + v_amount >= amount_paise THEN now() ELSE paid_at END,
        updated_at = now()
    WHERE id = v_installment.id;
    INSERT INTO public.payments(purpose, fee_installment_id, gateway, gateway_order_id, amount_paise, currency, status, signature_verified, captured_at, collected_by, receipt_note)
    VALUES ('installment', v_installment.id, 'cash', v_reference, v_amount, 'INR', 'captured', false, now(), p_actor_id, nullif(left(coalesce(v_item->>'receiptNote', ''), 500), ''));
    v_result := jsonb_build_object('cashReceiptReference', v_reference, 'installmentId', v_installment.id,
      'paidPaise', v_installment.amount_paid_paise + v_amount,
      'pendingPaise', v_installment.amount_paise - v_installment.amount_paid_paise - v_amount);
    v_results := v_results || jsonb_build_array(v_result);
  END LOOP;
  RETURN jsonb_build_object('success', true, 'payments', v_results, 'message', 'Selected cash payments were recorded and individual receipts were generated.');
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_record_student_cash_payments(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_record_student_cash_payments(uuid, uuid, jsonb) TO service_role;

COMMIT;
