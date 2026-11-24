
-- ACST email dispatcher: safely claim queued emails and record delivery results.
-- Only the backend service_role may execute these functions.

CREATE OR REPLACE FUNCTION public.service_claim_acst_email_notifications(
    p_limit integer DEFAULT 10
)
RETURNS TABLE (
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
SET search_path = pg_catalog, public, private
AS $$
    WITH candidates AS (
        SELECT o.id
        FROM private.acst_notification_outbox AS o
        WHERE o.channel = 'email'
          AND o.notification_kind = 'exam_schedule'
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
$$;


CREATE OR REPLACE FUNCTION public.service_complete_acst_email_notification(
    p_notification_id uuid,
    p_success boolean,
    p_error text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
    v_updated integer;
BEGIN
    UPDATE private.acst_notification_outbox
    SET delivery_status = CASE
            WHEN p_success THEN 'sent'
            ELSE 'failed'
        END,
        sent_at = CASE
            WHEN p_success THEN now()
            ELSE NULL
        END,
        last_error = CASE
            WHEN p_success THEN NULL
            ELSE left(COALESCE(p_error, 'Email delivery failed.'), 2000)
        END,
        updated_at = now()
    WHERE id = p_notification_id
      AND channel = 'email'
      AND notification_kind = 'exam_schedule'
      AND delivery_status = 'sending';

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    RETURN v_updated = 1;
END;
$$;


-- Do not expose these operations to browser-authenticated users.
REVOKE ALL ON FUNCTION
    public.service_claim_acst_email_notifications(integer)
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION
    public.service_complete_acst_email_notification(uuid, boolean, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
    public.service_claim_acst_email_notifications(integer)
TO service_role;

GRANT EXECUTE ON FUNCTION
    public.service_complete_acst_email_notification(uuid, boolean, text)
TO service_role;
