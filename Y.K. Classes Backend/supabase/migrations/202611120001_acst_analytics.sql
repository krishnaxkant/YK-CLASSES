
-- ==========================================
-- Y.K. CLASSES: ACST PAYMENT ANALYTICS
-- ==========================================

CREATE TABLE IF NOT EXISTS private.acst_payment_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    razorpay_event_id text NOT NULL UNIQUE,

    event_type text NOT NULL CHECK (
        event_type IN (
            'payment.authorized',
            'payment.captured',
            'payment.failed',
            'refund.created',
            'refund.processed',
            'refund.failed'
        )
    ),

    razorpay_order_id text,
    razorpay_payment_id text,
    razorpay_refund_id text,

    amount_paise bigint NOT NULL DEFAULT 0
        CHECK (amount_paise >= 0),

    currency text NOT NULL DEFAULT 'INR',

    event_created_at timestamptz,
    received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS
    idx_acst_payment_events_order
ON private.acst_payment_events (razorpay_order_id);

CREATE INDEX IF NOT EXISTS
    idx_acst_payment_events_payment
ON private.acst_payment_events (razorpay_payment_id);

CREATE INDEX IF NOT EXISTS
    idx_acst_payment_events_type
ON private.acst_payment_events (event_type);


-- ==========================================
-- SECURE EVENT RECORDING FUNCTION
-- Backend service role only
-- ==========================================

CREATE OR REPLACE FUNCTION public.api_record_acst_payment_event(
    p_event_id text,
    p_event_type text,
    p_razorpay_order_id text,
    p_razorpay_payment_id text,
    p_razorpay_refund_id text,
    p_amount_paise bigint,
    p_currency text,
    p_event_created_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN

    IF nullif(btrim(coalesce(p_event_id, '')), '') IS NULL
       OR char_length(p_event_id) > 128 THEN
        RAISE EXCEPTION 'Invalid Razorpay event ID.';
    END IF;

    IF p_event_type NOT IN (
        'payment.authorized',
        'payment.captured',
        'payment.failed',
        'refund.created',
        'refund.processed',
        'refund.failed'
    ) THEN
        RAISE EXCEPTION 'Unsupported Razorpay event type.';
    END IF;

    IF p_amount_paise IS NULL OR p_amount_paise < 0 THEN
        RAISE EXCEPTION 'Invalid payment event amount.';
    END IF;

    INSERT INTO private.acst_payment_events (
        razorpay_event_id,
        event_type,
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_refund_id,
        amount_paise,
        currency,
        event_created_at
    )
    VALUES (
        btrim(p_event_id),
        p_event_type,
        nullif(btrim(coalesce(p_razorpay_order_id, '')), ''),
        nullif(btrim(coalesce(p_razorpay_payment_id, '')), ''),
        nullif(btrim(coalesce(p_razorpay_refund_id, '')), ''),
        p_amount_paise,
        upper(coalesce(nullif(btrim(p_currency), ''), 'INR')),
        p_event_created_at
    )
    ON CONFLICT (razorpay_event_id) DO NOTHING;

END;
$function$;


REVOKE ALL ON FUNCTION public.api_record_acst_payment_event(
    text,
    text,
    text,
    text,
    text,
    bigint,
    text,
    timestamptz
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.api_record_acst_payment_event(
    text,
    text,
    text,
    text,
    text,
    bigint,
    text,
    timestamptz
) TO service_role;
