-- ACST WhatsApp Worker RPCs + Un-admitted ACST Marketing Lead Filter
-- Ensures:
-- 1. ACST registration confirmations, seating plans, and results can be dispatched via WhatsApp.
-- 2. Marketing messages ONLY target non-admitted ACST applicants and strictly exclude already-admitted students.

BEGIN;

CREATE OR REPLACE FUNCTION public.service_claim_acst_whatsapp_notifications(p_limit integer DEFAULT 10)
RETURNS TABLE (
  id uuid,
  application_id uuid,
  session_id uuid,
  seat_assignment_id uuid,
  notification_kind text,
  recipient text,
  payload jsonb,
  attempt_count integer,
  is_already_admitted boolean
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
  WITH candidates AS (
    SELECT o.id
    FROM private.acst_notification_outbox o
    WHERE o.channel = 'whatsapp'
      AND o.notification_kind IN ('exam_schedule', 'registration_confirmation', 'result_published')
      AND o.attempt_count < 5
      AND o.created_at >= now() - interval '48 hours'
      AND (
        o.delivery_status = 'pending'
        OR (o.delivery_status = 'sending' AND o.updated_at < now() - interval '15 minutes')
      )
    ORDER BY o.created_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 50))
    FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE private.acst_notification_outbox o
       SET delivery_status = 'sending',
           attempt_count = o.attempt_count + 1,
           last_error = NULL,
           updated_at = now()
      FROM candidates c
     WHERE o.id = c.id
    RETURNING o.id, o.application_id, o.session_id, o.seat_assignment_id,
              o.notification_kind, o.recipient, o.payload, o.attempt_count
  )
  SELECT
    cl.id,
    cl.application_id,
    cl.session_id,
    cl.seat_assignment_id,
    cl.notification_kind,
    cl.recipient,
    cl.payload,
    cl.attempt_count,
    (
      EXISTS (
        SELECT 1
        FROM public.admission_applications aa
        WHERE aa.acst_application_id = cl.application_id
          AND aa.enrolled_student_id IS NOT NULL
      )
      OR EXISTS (
        SELECT 1
        FROM private.student_private_details spd
        JOIN public.enrollments e
          ON e.student_id = spd.student_id
         AND e.status = 'active'
        WHERE length(right(regexp_replace(COALESCE(cl.recipient, ''), '[^0-9]', '', 'g'), 10)) = 10
          AND (
            right(regexp_replace(COALESCE(spd.student_phone, ''), '[^0-9]', '', 'g'), 10) =
              right(regexp_replace(COALESCE(cl.recipient, ''), '[^0-9]', '', 'g'), 10)
            OR right(regexp_replace(COALESCE(spd.guardian_phone, ''), '[^0-9]', '', 'g'), 10) =
              right(regexp_replace(COALESCE(cl.recipient, ''), '[^0-9]', '', 'g'), 10)
          )
      )
    ) AS is_already_admitted
  FROM claimed cl;
$function$;

CREATE OR REPLACE FUNCTION public.service_complete_acst_whatsapp_notification(
  p_notification_id uuid,
  p_success boolean,
  p_error text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
DECLARE
  v_updated integer;
BEGIN
  UPDATE private.acst_notification_outbox
     SET delivery_status = CASE WHEN p_success THEN 'sent' ELSE 'failed' END,
         sent_at = CASE WHEN p_success THEN now() ELSE NULL END,
         last_error = CASE WHEN p_success THEN NULL ELSE left(COALESCE(p_error, 'WhatsApp delivery failed.'), 2000) END,
         updated_at = now()
   WHERE id = p_notification_id
     AND channel = 'whatsapp'
     AND notification_kind IN ('exam_schedule', 'registration_confirmation', 'result_published')
     AND delivery_status = 'sending';

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

-- Returns deduplicated WhatsApp leads from ACST registrations strictly EXCLUDING
-- anyone already admitted as an active Y.K. Classes student.
CREATE OR REPLACE FUNCTION public.service_list_unadmitted_acst_leads(p_limit integer DEFAULT 200)
RETURNS TABLE (
  application_id uuid,
  application_number text,
  full_name text,
  class_code text,
  phone text,
  recipient_role text,
  registered_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
  WITH admitted_phones AS (
    SELECT DISTINCT right(regexp_replace(p.phone_val, '[^0-9]', '', 'g'), 10) AS norm_phone
    FROM private.student_private_details spd
    JOIN public.enrollments e
      ON e.student_id = spd.student_id
     AND e.status = 'active'
    CROSS JOIN LATERAL (VALUES (spd.student_phone), (spd.guardian_phone)) AS p(phone_val)
    WHERE p.phone_val IS NOT NULL
      AND length(right(regexp_replace(p.phone_val, '[^0-9]', '', 'g'), 10)) = 10
  ),
  raw_leads AS (
    SELECT
      a.id AS application_id,
      a.application_number,
      d.full_name,
      a.class_code,
      v.phone_val AS raw_phone,
      right(regexp_replace(COALESCE(v.phone_val, ''), '[^0-9]', '', 'g'), 10) AS norm_phone,
      v.role_val AS recipient_role,
      a.created_at AS registered_at
    FROM private.acst_applications a
    JOIN private.acst_applicant_details d ON d.application_id = a.id
    CROSS JOIN LATERAL (
      VALUES (d.phone, 'applicant'::text), (d.guardian_phone, 'guardian'::text)
    ) AS v(phone_val, role_val)
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.admission_applications aa
      WHERE aa.acst_application_id = a.id
        AND aa.enrolled_student_id IS NOT NULL
    )
    AND v.phone_val IS NOT NULL
    AND length(right(regexp_replace(COALESCE(v.phone_val, ''), '[^0-9]', '', 'g'), 10)) = 10
  ),
  eligible AS (
    SELECT rl.*
    FROM raw_leads rl
    LEFT JOIN admitted_phones ap ON ap.norm_phone = rl.norm_phone
    WHERE ap.norm_phone IS NULL
  ),
  deduped AS (
    SELECT DISTINCT ON (norm_phone)
      application_id,
      application_number,
      full_name,
      class_code,
      norm_phone AS phone,
      recipient_role,
      registered_at
    FROM eligible
    ORDER BY norm_phone, registered_at DESC, CASE recipient_role WHEN 'applicant' THEN 0 ELSE 1 END
  )
  SELECT
    application_id,
    application_number,
    full_name,
    class_code,
    phone,
    recipient_role,
    registered_at
  FROM deduped
  ORDER BY registered_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000));
$function$;

REVOKE ALL ON FUNCTION public.service_claim_acst_whatsapp_notifications(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.service_complete_acst_whatsapp_notification(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.service_list_unadmitted_acst_leads(integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.service_claim_acst_whatsapp_notifications(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.service_complete_acst_whatsapp_notification(uuid, boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.service_list_unadmitted_acst_leads(integer) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
