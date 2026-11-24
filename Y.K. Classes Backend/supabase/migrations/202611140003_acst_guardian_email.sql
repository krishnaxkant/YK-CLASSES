
BEGIN;

-- 1. Preserve existing records; old rows remain NULL.
ALTER TABLE private.acst_payment_orders
ADD COLUMN IF NOT EXISTS guardian_email text;

ALTER TABLE private.acst_applicant_details
ADD COLUMN IF NOT EXISTS guardian_email text;

-- 2. Copy guardian email to applicant details after successful payment.
CREATE OR REPLACE FUNCTION private.sync_acst_guardian_email()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.application_id IS NOT NULL
     AND NEW.guardian_email IS NOT NULL THEN

    UPDATE private.acst_applicant_details
    SET guardian_email = NEW.guardian_email,
        updated_at = now()
    WHERE application_id = NEW.application_id;

  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_acst_guardian_email
ON private.acst_payment_orders;

CREATE TRIGGER trg_sync_acst_guardian_email
AFTER UPDATE OF application_id
ON private.acst_payment_orders
FOR EACH ROW
WHEN (NEW.application_id IS NOT NULL)
EXECUTE FUNCTION private.sync_acst_guardian_email();


-- 3. Backward-compatible RPC with mandatory guardian email.
-- The existing 10-parameter RPC remains unchanged.
CREATE OR REPLACE FUNCTION public.api_create_acst_payment_intent(
  p_razorpay_order_id text,
  p_batch_id uuid,
  p_full_name text,
  p_date_of_birth date,
  p_email text,
  p_phone text,
  p_guardian_name text,
  p_guardian_phone text,
  p_school_name text,
  p_coupon_code text,
  p_guardian_email text
)
RETURNS TABLE (
  payment_intent_id uuid,
  razorpay_order_id text,
  registration_fee_paise bigint,
  coupon_code text,
  coupon_discount_paise bigint,
  expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_guardian_email text :=
    lower(btrim(coalesce(p_guardian_email, '')));
  v_result record;
BEGIN
  IF char_length(v_guardian_email) > 254
     OR v_guardian_email !~*
       '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+$'
  THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'Enter a valid parent/guardian email address.';
  END IF;

  -- Run the original trusted payment-intent validation and creation.
  SELECT *
  INTO v_result
  FROM public.api_create_acst_payment_intent(
    p_razorpay_order_id,
    p_batch_id,
    p_full_name,
    p_date_of_birth,
    p_email,
    p_phone,
    p_guardian_name,
    p_guardian_phone,
    p_school_name,
    p_coupon_code
  );

  -- Attach the mandatory guardian email to the same pending order.
  UPDATE private.acst_payment_orders
  SET guardian_email = v_guardian_email,
      updated_at = now()
  WHERE razorpay_order_id = btrim(p_razorpay_order_id);

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'Unable to save guardian email.';
  END IF;

  RETURN QUERY
  SELECT
    v_result.payment_intent_id,
    v_result.razorpay_order_id,
    v_result.registration_fee_paise,
    v_result.coupon_code,
    v_result.coupon_discount_paise,
    v_result.expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.api_create_acst_payment_intent(
  text, uuid, text, date, text, text, text, text, text, text, text
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.api_create_acst_payment_intent(
  text, uuid, text, date, text, text, text, text, text, text, text
) TO service_role;

COMMIT;
