BEGIN;

-- Suppress non-paid retry orders from the registration-level Funds view
-- once the same applicant has a verified paid order for the same batch.
-- The original payment order and its events remain stored for audit history.
CREATE OR REPLACE FUNCTION private.acst_order_has_paid_sibling(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
    SELECT EXISTS (
        SELECT 1
        FROM private.acst_payment_orders current_order
        JOIN private.acst_payment_orders paid_order
          ON paid_order.target_batch_id = current_order.target_batch_id
         AND lower(btrim(paid_order.email)) = lower(btrim(current_order.email))
         AND regexp_replace(paid_order.phone, '[^0-9]', '', 'g')
             = regexp_replace(current_order.phone, '[^0-9]', '', 'g')
         AND paid_order.date_of_birth = current_order.date_of_birth
        WHERE current_order.id = p_order_id
          AND paid_order.id <> current_order.id
          AND paid_order.status = 'paid'
          AND paid_order.razorpay_payment_id IS NOT NULL
          AND paid_order.application_id IS NOT NULL
          AND paid_order.completed_at IS NOT NULL
    );
$function$;

REVOKE ALL ON FUNCTION private.acst_order_has_paid_sibling(uuid)
FROM PUBLIC, anon, authenticated, service_role;


CREATE OR REPLACE FUNCTION public.admin_get_acst_analytics()
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO ''
AS $function$

WITH app_data AS (
    SELECT
        a.id,
        a.application_number,
        a.class_code,
        cl.class_name,
        a.course_id,
        c.course_name,
        a.target_batch_id,
        b.batch_name,
        a.created_at,
        a.test_date,
        a.test_status,
        d.full_name,
        d.email,
        d.phone,
        d.guardian_name,
        d.guardian_phone,
        d.school_name,

        EXISTS (
            SELECT 1
            FROM public.admission_applications aa
            JOIN public.enrollments e
                ON e.admission_application_id = aa.id
            JOIN public.students s
                ON s.user_id = e.student_id
            WHERE aa.acst_application_id = a.id
        ) AS admitted,

        (
            SELECT s.roll_number
            FROM public.admission_applications aa
            JOIN public.enrollments e
                ON e.admission_application_id = aa.id
            JOIN public.students s
                ON s.user_id = e.student_id
            WHERE aa.acst_application_id = a.id
            ORDER BY e.enrolled_at DESC, e.created_at DESC
            LIMIT 1
        ) AS roll_number,

        (
            SELECT e.status::text
            FROM public.admission_applications aa
            JOIN public.enrollments e
                ON e.admission_application_id = aa.id
            JOIN public.students s
                ON s.user_id = e.student_id
            WHERE aa.acst_application_id = a.id
            ORDER BY e.enrolled_at DESC, e.created_at DESC
            LIMIT 1
        ) AS enrollment_status

    FROM private.acst_applications a
    LEFT JOIN private.acst_applicant_details d
        ON d.application_id = a.id
    LEFT JOIN public.classes cl
        ON cl.class_code = a.class_code
    LEFT JOIN public.courses c
        ON c.id = a.course_id
    LEFT JOIN public.batches b
        ON b.id = a.target_batch_id
),

refunds AS (
    SELECT
        razorpay_order_id,
        SUM(amount_paise) FILTER (
            WHERE event_type = 'refund.processed'
        ) AS refunded_paise,
        COUNT(*) FILTER (
            WHERE event_type = 'payment.failed'
        ) AS failed_attempts
    FROM private.acst_payment_events
    GROUP BY razorpay_order_id
),

payment_summary AS (
    SELECT
        COUNT(*) FILTER (
            WHERE status = 'paid'
              AND razorpay_payment_id IS NOT NULL
        ) AS paid_orders,

        COALESCE(SUM(registration_fee_paise + coupon_discount_paise)
            FILTER (WHERE status = 'paid'), 0) AS original_fee_paise,

        COALESCE(SUM(coupon_discount_paise)
            FILTER (WHERE status = 'paid'), 0) AS coupon_discount_paise,

        COALESCE(SUM(registration_fee_paise)
            FILTER (
                WHERE status = 'paid'
                  AND razorpay_payment_id IS NOT NULL
            ), 0) AS gross_collected_paise,

        COUNT(*) FILTER (
            WHERE status = 'created'
              AND NOT private.acst_order_has_paid_sibling(id)
        ) AS pending_orders,

        COUNT(*) FILTER (
            WHERE status = 'expired'
              AND NOT private.acst_order_has_paid_sibling(id)
        ) AS expired_orders

    FROM private.acst_payment_orders
),

refund_summary AS (
    SELECT
        COALESCE(SUM(amount_paise), 0) AS refunded_paise
    FROM private.acst_payment_events
    WHERE event_type = 'refund.processed'
),

event_summary AS (
    SELECT
        COUNT(*) FILTER (
            WHERE event_type = 'payment.failed'
        ) AS failed_attempts,

        COUNT(DISTINCT created_event.razorpay_refund_id)
        FILTER (
            WHERE created_event.event_type = 'refund.created'
              AND created_event.razorpay_refund_id IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM private.acst_payment_events processed_event
                  WHERE processed_event.event_type = 'refund.processed'
                    AND processed_event.razorpay_refund_id =
                        created_event.razorpay_refund_id
              )
        ) AS pending_refunds

    FROM private.acst_payment_events created_event
),

class_summary AS (
    SELECT
        cl.class_code,
        cl.class_name,
        cl.sort_order,

        COUNT(a.id) AS total_registrations,

        COUNT(a.id) FILTER (
            WHERE a.admitted
        ) AS admitted_count,

        COUNT(a.id) FILTER (
            WHERE NOT a.admitted
        ) AS not_admitted_count,

        COALESCE(SUM(po.registration_fee_paise + po.coupon_discount_paise)
            FILTER (WHERE po.status = 'paid'), 0) AS original_fee_paise,

        COALESCE(SUM(po.coupon_discount_paise)
            FILTER (WHERE po.status = 'paid'), 0) AS coupon_discount_paise,

        COALESCE(SUM(po.registration_fee_paise)
            FILTER (WHERE po.status = 'paid'), 0) AS gross_collected_paise,

        COALESCE(SUM(r.refunded_paise), 0) AS refunded_paise

    FROM public.classes cl
    LEFT JOIN app_data a
        ON a.class_code = cl.class_code
    LEFT JOIN private.acst_payment_orders po
        ON po.application_id = a.id
       AND po.status = 'paid'
    LEFT JOIN refunds r
        ON r.razorpay_order_id = po.razorpay_order_id

    GROUP BY cl.class_code, cl.class_name, cl.sort_order
),

tuition_summary AS (
    SELECT
        COUNT(*) AS successful_payments,
        COALESCE(SUM(amount_paise), 0) AS collected_paise
    FROM public.payments
    WHERE purpose::text = 'installment'
      AND status::text = 'captured'
      AND signature_verified = true
)

SELECT jsonb_build_object(

    'summary', (
        SELECT jsonb_build_object(
            'totalRegistrations',
                (SELECT COUNT(*) FROM app_data),

            'admittedCount',
                (SELECT COUNT(*) FROM app_data WHERE admitted),

            'notAdmittedCount',
                (SELECT COUNT(*) FROM app_data WHERE NOT admitted),

            'totalPaidOrders', ps.paid_orders,
            'originalFeePaise', ps.original_fee_paise,
            'couponDiscountPaise', ps.coupon_discount_paise,
            'grossCollectedPaise', ps.gross_collected_paise,

            'refundedPaise', rs.refunded_paise,

            'netCollectedPaise',
                ps.gross_collected_paise - rs.refunded_paise,

            'pendingOrders', ps.pending_orders,
            'expiredOrders', ps.expired_orders,
            'failedAttempts', es.failed_attempts,
            'pendingRefunds', es.pending_refunds
        )
        FROM payment_summary ps
        CROSS JOIN refund_summary rs
        CROSS JOIN event_summary es
    ),

    'classes', (
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'classCode', class_code,
                    'className', class_name,
                    'totalRegistrations', total_registrations,
                    'admittedCount', admitted_count,
                    'notAdmittedCount', not_admitted_count,
                    'originalFeePaise', original_fee_paise,
                    'couponDiscountPaise', coupon_discount_paise,
                    'grossCollectedPaise', gross_collected_paise,
                    'refundedPaise', refunded_paise,
                    'netCollectedPaise',
                        gross_collected_paise - refunded_paise
                )
                ORDER BY sort_order
            ),
            '[]'::jsonb
        )
        FROM class_summary
    ),

    'applications', (
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'applicationId', id,
                    'applicationNumber', application_number,
                    'fullName', full_name,
                    'email', email,
                    'phone', phone,
                    'guardianName', guardian_name,
                    'guardianPhone', guardian_phone,
                    'schoolName', school_name,
                    'classCode', class_code,
                    'className', class_name,
                    'courseName', course_name,
                    'batchName', batch_name,
                    'createdAt', created_at,
                    'testDate', test_date,
                    'testStatus', test_status,
                    'admitted', admitted,
                    'rollNumber', roll_number,
                    'enrollmentStatus', enrollment_status
                )
                ORDER BY created_at DESC
            ),
            '[]'::jsonb
        )
        FROM app_data
    ),

    'registrationPayments', (
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'orderId', po.razorpay_order_id,
                    'paymentId', po.razorpay_payment_id,
                    'refundAmountPaise', COALESCE(r.refunded_paise, 0),
                    'failedAttempts', COALESCE(r.failed_attempts, 0),
                    'applicationNumber', a.application_number,
                    'fullName', COALESCE(d.full_name, po.full_name),
                    'classCode', COALESCE(a.class_code, c.class_code),
                    'status', po.status,
                    'originalFeePaise',
                        po.registration_fee_paise + po.coupon_discount_paise,
                    'discountPaise', po.coupon_discount_paise,
                    'payablePaise', po.registration_fee_paise,
                    'actualPaidPaise',
                        CASE
                            WHEN po.status = 'paid'
                             AND po.razorpay_payment_id IS NOT NULL
                            THEN po.registration_fee_paise
                            ELSE 0
                        END,
                    'paymentCreatedAt', po.payment_created_at,
                    'createdAt', po.created_at
                )
                ORDER BY po.created_at DESC
            ) FILTER (
                WHERE po.status = 'paid'
                   OR NOT private.acst_order_has_paid_sibling(po.id)
            ),
            '[]'::jsonb
        )
        FROM private.acst_payment_orders po
        LEFT JOIN private.acst_applications a
            ON a.id = po.application_id
        LEFT JOIN private.acst_applicant_details d
            ON d.application_id = a.id
        LEFT JOIN public.batches b
            ON b.id = po.target_batch_id
        LEFT JOIN public.courses c
            ON c.id = b.course_id
        LEFT JOIN refunds r
            ON r.razorpay_order_id = po.razorpay_order_id
    ),

    'tuitionSummary', (
        SELECT jsonb_build_object(
            'successfulPayments', successful_payments,
            'collectedPaise', collected_paise
        )
        FROM tuition_summary
    )

);

$function$;

REVOKE ALL ON FUNCTION public.admin_get_acst_analytics()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_get_acst_analytics()
TO service_role;


-- Funds transaction list: keep successful payments visible, but suppress
-- non-paid attempts when the same applicant has a successful retry.
CREATE OR REPLACE FUNCTION public.admin_get_acst_payment_report()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$

WITH event_summary AS (
    SELECT
        pe.razorpay_order_id,
        COUNT(*) FILTER (
            WHERE pe.event_type = 'payment.failed'
        ) AS failed_attempts
    FROM private.acst_payment_events pe
    WHERE pe.razorpay_order_id IS NOT NULL
    GROUP BY pe.razorpay_order_id
)

SELECT COALESCE(
    jsonb_agg(
        jsonb_build_object(
            'fullName', po.full_name,
            'phone', po.phone,
            'className', cl.class_name,
            'courseName', c.course_name,
            'applicationNumber', a.application_number,
            'actualPaidPaise',
                CASE
                    WHEN po.status = 'paid'
                     AND po.razorpay_payment_id IS NOT NULL
                    THEN po.registration_fee_paise
                    ELSE 0
                END,
            'status',
                CASE
                    WHEN po.status = 'paid'
                     AND po.razorpay_payment_id IS NOT NULL
                    THEN 'paid'
                    WHEN po.status = 'expired'
                    THEN 'expired'
                    WHEN COALESCE(es.failed_attempts, 0) > 0
                    THEN 'failed'
                    ELSE po.status
                END
        )
        ORDER BY po.created_at DESC
    ),
    '[]'::jsonb
)
FROM private.acst_payment_orders po
LEFT JOIN private.acst_applications a
    ON a.id = po.application_id
LEFT JOIN public.batches b
    ON b.id = po.target_batch_id
LEFT JOIN public.courses c
    ON c.id = b.course_id
LEFT JOIN public.classes cl
    ON cl.class_code = COALESCE(a.class_code, c.class_code)
LEFT JOIN event_summary es
    ON es.razorpay_order_id = po.razorpay_order_id
WHERE po.status = 'paid'
   OR NOT private.acst_order_has_paid_sibling(po.id);

$function$;


COMMIT;
