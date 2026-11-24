
-- 202611140007_acst_registration_confirmation.sql
-- Queue registration confirmations atomically with successful payment completion.
-- Preserve the existing Razorpay validation and idempotent callback behaviour.

CREATE OR REPLACE FUNCTION public.api_complete_acst_paid_registration(
    p_razorpay_order_id text,
    p_razorpay_payment_id text,
    p_payment_amount_paise bigint,
    p_payment_created_at timestamp with time zone
)
RETURNS TABLE(
    application_id uuid,
    application_number text,
    created_at timestamp with time zone,
    registration_fee_paise bigint,
    coupon_code text,
    coupon_discount_paise bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_intent private.acst_payment_orders%ROWTYPE;
    v_academic_year_id uuid;
    v_course_id uuid;
    v_class_code text;
    v_application_id uuid;
    v_application_number text;
    v_application_created_at timestamptz;
    v_now timestamptz := now();
BEGIN
    IF nullif(btrim(coalesce(p_razorpay_order_id, '')), '') IS NULL
       OR nullif(btrim(coalesce(p_razorpay_payment_id, '')), '') IS NULL THEN
        RAISE EXCEPTION USING
            errcode = 'P0001',
            message = 'Payment identifiers are required.';
    END IF;

    SELECT *
      INTO v_intent
      FROM private.acst_payment_orders po
     WHERE po.razorpay_order_id = btrim(p_razorpay_order_id)
     FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            errcode = 'P0001',
            message = 'This payment order was not found.';
    END IF;

    -- Safe retry: callback and webhook may both report the same captured payment.
    IF v_intent.status = 'paid' THEN
        IF v_intent.razorpay_payment_id <> btrim(p_razorpay_payment_id)
           OR v_intent.application_id IS NULL THEN
            RAISE EXCEPTION USING
                errcode = 'P0001',
                message = 'This order has already been completed with a different payment.';
        END IF;

        SELECT aa.application_number, aa.created_at
          INTO v_application_number, v_application_created_at
          FROM private.acst_applications aa
         WHERE aa.id = v_intent.application_id;

        RETURN QUERY
        SELECT
            v_intent.application_id,
            v_application_number,
            v_application_created_at,
            v_intent.registration_fee_paise,
            v_intent.coupon_code,
            v_intent.coupon_discount_paise;
        RETURN;
    END IF;

    IF v_intent.status <> 'created' THEN
        RAISE EXCEPTION USING
            errcode = 'P0001',
            message = 'This payment order is no longer active.';
    END IF;

    IF p_payment_amount_paise IS DISTINCT FROM v_intent.registration_fee_paise THEN
        RAISE EXCEPTION USING
            errcode = 'P0001',
            message = 'The captured payment amount does not match the ACST fee.';
    END IF;

    IF p_payment_created_at IS NULL
       OR p_payment_created_at < (v_intent.created_at - interval '2 minutes')
       OR p_payment_created_at > (v_now + interval '5 minutes') THEN
        RAISE EXCEPTION USING
            errcode = 'P0001',
            message = 'The payment timestamp is invalid. Please contact Y.K. Classes.';
    END IF;

    IF v_intent.full_name IS NULL
       OR char_length(v_intent.full_name) < 2
       OR v_intent.date_of_birth IS NULL
       OR v_intent.date_of_birth > current_date
       OR v_intent.email !~* '^[A-Z0-9.!#$%&''*+/=?^_`{\|}~-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+$'
       OR v_intent.guardian_email IS NULL
       OR v_intent.guardian_email !~* '^[A-Z0-9.!#$%&''*+/=?^_`{\|}~-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+$'
       OR v_intent.phone !~ '^[0-9+() .-]{7,20}$'
       OR v_intent.guardian_phone !~ '^[0-9+() .-]{7,20}$' THEN
        RAISE EXCEPTION USING
            errcode = 'P0001',
            message = 'The saved student or guardian details are invalid. Please contact Y.K. Classes.';
    END IF;

    -- The payment intent must have been created during the batch's official
    -- registration window. Payment may finish shortly after the window closes.
    SELECT b.academic_year_id, b.course_id, c.class_code
      INTO v_academic_year_id, v_course_id, v_class_code
      FROM public.batches b
      JOIN public.courses c ON c.id = b.course_id
      JOIN public.classes cl ON cl.class_code = c.class_code
     WHERE b.id = v_intent.target_batch_id
       AND b.is_active = true
       AND c.is_active = true
       AND cl.is_active = true
       AND b.registration_opens_at IS NOT NULL
       AND b.registration_closes_at IS NOT NULL
       AND v_intent.created_at >= b.registration_opens_at
       AND v_intent.created_at <= b.registration_closes_at;

    IF v_academic_year_id IS NULL THEN
        RAISE EXCEPTION USING
            errcode = 'P0001',
            message = 'The selected batch is no longer available. Please contact Y.K. Classes.';
    END IF;

    INSERT INTO private.acst_applications AS aa (
        academic_year_id,
        class_code,
        course_id,
        target_batch_id,
        application_source,
        test_status,
        registration_fee_paise,
        coupon_code,
        coupon_discount_paise
    )
    VALUES (
        v_academic_year_id,
        v_class_code,
        v_course_id,
        v_intent.target_batch_id,
        'website',
        'registered',
        v_intent.registration_fee_paise,
        v_intent.coupon_code,
        v_intent.coupon_discount_paise
    )
    RETURNING aa.id, aa.application_number, aa.created_at
    INTO v_application_id, v_application_number, v_application_created_at;

    INSERT INTO private.acst_applicant_details (
        application_id,
        full_name,
        date_of_birth,
        email,
        phone,
        guardian_name,
        guardian_phone,
        guardian_email,
        school_name
    )
    VALUES (
        v_application_id,
        v_intent.full_name,
        v_intent.date_of_birth,
        v_intent.email,
        v_intent.phone,
        v_intent.guardian_name,
        v_intent.guardian_phone,
        v_intent.guardian_email,
        v_intent.school_name
    );

    UPDATE private.acst_payment_orders
       SET status = 'paid',
           razorpay_payment_id = btrim(p_razorpay_payment_id),
           payment_created_at = p_payment_created_at,
           application_id = v_application_id,
           updated_at = v_now,
           completed_at = v_now
     WHERE id = v_intent.id;

    -- Queue all six possible destinations. Same destinations are deduplicated
    -- independently within each channel (email, SMS and WhatsApp).
    WITH recipient_candidates AS (
        SELECT 'email'::text AS channel,
               v_intent.email AS recipient,
               'applicant'::text AS recipient_role
        UNION ALL
        SELECT 'email', v_intent.guardian_email, 'guardian'
        UNION ALL
        SELECT 'sms', v_intent.phone, 'applicant'
        UNION ALL
        SELECT 'sms', v_intent.guardian_phone, 'guardian'
        UNION ALL
        SELECT 'whatsapp', v_intent.phone, 'applicant'
        UNION ALL
        SELECT 'whatsapp', v_intent.guardian_phone, 'guardian'
    ),
    normalized_recipients AS (
        SELECT
            rc.channel,
            rc.recipient,
            rc.recipient_role,
            CASE
                WHEN rc.channel = 'email' THEN lower(btrim(rc.recipient))
                ELSE
                    CASE
                        WHEN length(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g')) = 12
                         AND left(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 2) = '91'
                            THEN right(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 10)
                        WHEN length(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g')) = 11
                         AND left(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 1) = '0'
                            THEN right(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 10)
                        ELSE regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g')
                    END
            END AS normalized_recipient
        FROM recipient_candidates rc
        WHERE rc.recipient IS NOT NULL
          AND btrim(rc.recipient) <> ''
    ),
    deduplicated_recipients AS (
        SELECT
            nr.channel,
            nr.normalized_recipient,
            (
                array_agg(
                    btrim(nr.recipient)
                    ORDER BY CASE nr.recipient_role
                        WHEN 'applicant' THEN 0
                        ELSE 1
                    END
                )
            )[1] AS recipient,
            array_agg(DISTINCT nr.recipient_role) AS recipient_roles
        FROM normalized_recipients nr
        WHERE nr.normalized_recipient <> ''
        GROUP BY nr.channel, nr.normalized_recipient
    )
    INSERT INTO private.acst_notification_outbox (
        application_id,
        session_id,
        seat_assignment_id,
        notification_kind,
        channel,
        recipient,
        payload,
        idempotency_key
    )
    SELECT
        v_application_id,
        NULL,
        NULL,
        'registration_confirmation',
        dr.channel,
        dr.recipient,
        jsonb_build_object(
            'templateKey', 'acst_registration_confirmed',
            'notificationKind', 'registration_confirmation',
            'recipientRoles', to_jsonb(dr.recipient_roles),
            'student', jsonb_build_object(
                'applicationId', v_application_id,
                'applicationNumber', v_application_number,
                'fullName', v_intent.full_name,
                'classCode', v_class_code,
                'courseId', v_course_id,
                'email', v_intent.email,
                'phone', v_intent.phone,
                'guardianName', v_intent.guardian_name
            )
        ),
        format(
            'acst-registration:%s:%s:%s',
            v_application_id,
            dr.channel,
            dr.normalized_recipient
        )
    FROM deduplicated_recipients dr
    ON CONFLICT (idempotency_key) DO NOTHING;

    RETURN QUERY
    SELECT
        v_application_id,
        v_application_number,
        v_application_created_at,
        v_intent.registration_fee_paise,
        v_intent.coupon_code,
        v_intent.coupon_discount_paise;
END;
$function$;


-- Allow the existing email dispatcher to claim both email notification types.
CREATE OR REPLACE FUNCTION public.service_claim_acst_email_notifications(
    p_limit integer DEFAULT 10
)
RETURNS TABLE(
    id uuid,
    application_id uuid,
    session_id uuid,
    seat_assignment_id uuid,
    notification_kind text,
    recipient text,
    payload jsonb,
    attempt_count integer
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
    WITH candidates AS (
        SELECT o.id
        FROM private.acst_notification_outbox AS o
        WHERE o.channel = 'email'
          AND o.notification_kind IN (
              'exam_schedule',
              'registration_confirmation'
          )
          AND o.attempt_count < 5
          AND (
              o.delivery_status = 'pending'
              OR (
                  o.delivery_status = 'sending'
                  AND o.updated_at < now() - interval '15 minutes'
              )
          )
        ORDER BY o.created_at ASC
        LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 50))
        FOR UPDATE SKIP LOCKED
    ),
    claimed AS (
        UPDATE private.acst_notification_outbox AS o
        SET delivery_status = 'sending',
            attempt_count = o.attempt_count + 1,
            last_error = NULL,
            updated_at = now()
        FROM candidates AS c
        WHERE o.id = c.id
        RETURNING
            o.id,
            o.application_id,
            o.session_id,
            o.seat_assignment_id,
            o.notification_kind,
            o.recipient,
            o.payload,
            o.attempt_count
    )
    SELECT
        c.id,
        c.application_id,
        c.session_id,
        c.seat_assignment_id,
        c.notification_kind,
        c.recipient,
        c.payload,
        c.attempt_count
    FROM claimed AS c;
$function$;

REVOKE ALL ON FUNCTION public.service_claim_acst_email_notifications(integer)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.service_claim_acst_email_notifications(integer)
TO service_role;
