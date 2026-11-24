-- Student Portal: legacy roll number + DOB verification followed by email OTP, plus captured installment payments.
-- The OTP challenge flow is retired by migration 202611160006_student_dob_login_only.sql.
-- DOB is used as an identity check only; it is never the permanent account password.
BEGIN;

CREATE TABLE IF NOT EXISTS private.student_login_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE CASCADE,
  otp_hash text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS student_login_challenges_student_created_idx
  ON private.student_login_challenges(student_id, created_at DESC);
REVOKE ALL ON TABLE private.student_login_challenges FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.student_login_challenges TO service_role;

CREATE OR REPLACE FUNCTION public.api_create_student_login_challenge(
  p_roll_number text,
  p_date_of_birth date,
  p_otp_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_student_id uuid; v_email text; v_auth_email text; v_challenge_id uuid;
BEGIN
  IF nullif(btrim(p_roll_number), '') IS NULL OR p_date_of_birth IS NULL OR length(coalesce(p_otp_hash, '')) <> 64 THEN
    RETURN jsonb_build_object('success', false);
  END IF;
  SELECT s.user_id, d.student_email, l.auth_email
    INTO v_student_id, v_email, v_auth_email
  FROM public.students s
  JOIN public.profiles p ON p.id = s.user_id AND p.role = 'student' AND p.is_active IS TRUE
  JOIN private.student_private_details d ON d.student_id = s.user_id
  JOIN private.student_login_lookup l ON l.student_id = s.user_id AND l.roll_number = s.roll_number
  WHERE upper(s.roll_number) = upper(btrim(p_roll_number))
    AND d.date_of_birth = p_date_of_birth
    AND s.is_active IS TRUE;
  IF v_student_id IS NULL OR v_email IS NULL OR v_auth_email IS NULL THEN RETURN jsonb_build_object('success', false); END IF;

  UPDATE private.student_login_challenges SET used_at = now()
  WHERE student_id = v_student_id AND used_at IS NULL;
  INSERT INTO private.student_login_challenges(student_id, otp_hash)
  VALUES (v_student_id, p_otp_hash) RETURNING id INTO v_challenge_id;
  RETURN jsonb_build_object('success', true, 'challengeId', v_challenge_id, 'email', v_email, 'authEmail', v_auth_email);
END;
$function$;

CREATE OR REPLACE FUNCTION public.api_verify_student_login_challenge(
  p_challenge_id uuid,
  p_otp_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_challenge private.student_login_challenges%ROWTYPE; v_email text; v_auth_email text;
BEGIN
  SELECT * INTO v_challenge FROM private.student_login_challenges
  WHERE id = p_challenge_id FOR UPDATE;
  IF NOT FOUND OR v_challenge.used_at IS NOT NULL OR v_challenge.expires_at <= now() OR v_challenge.attempts >= 5 THEN
    RETURN jsonb_build_object('success', false);
  END IF;
  IF v_challenge.otp_hash <> p_otp_hash THEN
    UPDATE private.student_login_challenges SET attempts = attempts + 1 WHERE id = p_challenge_id;
    RETURN jsonb_build_object('success', false);
  END IF;
  SELECT d.student_email, l.auth_email INTO v_email, v_auth_email FROM private.student_private_details d JOIN private.student_login_lookup l ON l.student_id = d.student_id WHERE d.student_id = v_challenge.student_id;
  IF v_email IS NULL OR v_auth_email IS NULL THEN RETURN jsonb_build_object('success', false); END IF;
  UPDATE private.student_login_challenges SET used_at = now() WHERE id = p_challenge_id;
  RETURN jsonb_build_object('success', true, 'studentId', v_challenge.student_id, 'email', v_email, 'authEmail', v_auth_email);
END;
$function$;

REVOKE ALL ON FUNCTION public.api_create_student_login_challenge(text, date, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_verify_student_login_challenge(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_create_student_login_challenge(text, date, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_verify_student_login_challenge(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.api_complete_student_installment_payment(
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
DECLARE v_payment public.payments%ROWTYPE; v_installment public.fee_installments%ROWTYPE;
BEGIN
  SELECT * INTO v_payment FROM public.payments
  WHERE gateway_order_id = p_razorpay_order_id AND purpose::text = 'installment'
  FOR UPDATE;
  IF NOT FOUND OR v_payment.status::text = 'captured' THEN
    IF FOUND AND v_payment.gateway_payment_id = p_razorpay_payment_id THEN
      RETURN jsonb_build_object('success', true, 'alreadyCompleted', true);
    END IF;
    RAISE EXCEPTION 'Payment order is unavailable or already completed.';
  END IF;
  IF v_payment.gateway <> 'razorpay' THEN RAISE EXCEPTION 'This is not an online Razorpay payment order.'; END IF;
  SELECT fi.* INTO v_installment
  FROM public.fee_installments fi
  JOIN public.enrollments e ON e.id = fi.enrollment_id
  WHERE fi.id = v_payment.fee_installment_id AND e.student_id = p_student_id
  FOR UPDATE OF fi;
  IF NOT FOUND THEN RAISE EXCEPTION 'This installment does not belong to the signed-in student.'; END IF;
  IF v_payment.amount_paise <> p_payment_amount_paise OR p_payment_created_at IS NULL OR p_payment_created_at < (v_payment.created_at - interval '2 minutes') OR p_payment_created_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'Captured payment amount or timestamp does not match.';
  END IF;
  IF p_payment_amount_paise > v_installment.amount_paise - v_installment.amount_paid_paise THEN
    RAISE EXCEPTION 'Captured amount exceeds the remaining installment balance.';
  END IF;
  UPDATE public.fee_installments
  SET amount_paid_paise = amount_paid_paise + p_payment_amount_paise,
      status = CASE WHEN amount_paid_paise + p_payment_amount_paise >= amount_paise THEN 'paid'::public.installment_status ELSE 'partially_paid'::public.installment_status END,
      paid_at = CASE WHEN amount_paid_paise + p_payment_amount_paise >= amount_paise THEN now() ELSE paid_at END,
      updated_at = now()
  WHERE id = v_installment.id;
  UPDATE public.payments
  SET status = 'captured', signature_verified = true, gateway_payment_id = p_razorpay_payment_id,
      captured_at = p_payment_created_at, updated_at = now()
  WHERE id = v_payment.id;
  RETURN jsonb_build_object('success', true, 'installmentId', v_installment.id,
    'paidPaise', v_installment.amount_paid_paise + p_payment_amount_paise,
    'pendingPaise', v_installment.amount_paise - v_installment.amount_paid_paise - p_payment_amount_paise);
END;
$function$;
REVOKE ALL ON FUNCTION public.api_complete_student_installment_payment(uuid, text, text, bigint, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_complete_student_installment_payment(uuid, text, text, bigint, timestamptz) TO service_role;

COMMIT;
