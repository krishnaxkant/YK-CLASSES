-- Marketing Leads CRM, WhatsApp Campaign Logs, and 2-Way WhatsApp Inbox
-- Strictly server-only (RLS enabled with no public/anon/authenticated policies).
-- Hard-enforces exclusion of already-admitted students (and their guardians) and opted-out users.

BEGIN;

-- 1. Marketing Leads CRM
CREATE TABLE IF NOT EXISTS public.marketing_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_normalized text NOT NULL UNIQUE,
  phone_intl text NOT NULL,
  full_name text NOT NULL,
  class_level text,
  target_exam text,
  source text NOT NULL DEFAULT 'website_enquiry',
  consent_given boolean NOT NULL DEFAULT true,
  consent_source text NOT NULL DEFAULT 'website_form',
  consent_given_at timestamptz NOT NULL DEFAULT now(),
  notes text,
  opted_out boolean NOT NULL DEFAULT false,
  opted_out_at timestamptz,
  manual_excluded boolean NOT NULL DEFAULT false,
  last_campaigned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_marketing_leads_exam_class
  ON public.marketing_leads (target_exam, class_level);
CREATE INDEX IF NOT EXISTS idx_marketing_leads_source
  ON public.marketing_leads (source);
CREATE INDEX IF NOT EXISTS idx_marketing_leads_opted_out
  ON public.marketing_leads (opted_out, manual_excluded);

-- 2. Marketing Campaigns
CREATE TABLE IF NOT EXISTS public.marketing_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  template_key text NOT NULL,
  template_sid text NOT NULL,
  template_params jsonb NOT NULL DEFAULT '{}'::jsonb,
  filters jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_targeted integer NOT NULL DEFAULT 0,
  sent_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  skipped_count integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_marketing_campaigns_created
  ON public.marketing_campaigns (created_at DESC);

-- 3. Per-recipient Campaign Delivery Logs
CREATE TABLE IF NOT EXISTS public.marketing_campaign_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES public.marketing_campaigns(id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.marketing_leads(id) ON DELETE SET NULL,
  phone_normalized text NOT NULL,
  phone_intl text NOT NULL,
  recipient_name text,
  status text NOT NULL CHECK (status IN ('sent', 'failed', 'skipped')),
  twilio_sid text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_marketing_campaign_logs_campaign
  ON public.marketing_campaign_logs (campaign_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_marketing_campaign_logs_phone
  ON public.marketing_campaign_logs (phone_normalized, created_at DESC);

-- 4. 2-Way WhatsApp Inbox Messages
CREATE TABLE IF NOT EXISTS public.whatsapp_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_normalized text NOT NULL,
  phone_intl text NOT NULL,
  profile_name text,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  body text NOT NULL,
  twilio_sid text,
  is_auto_reply boolean NOT NULL DEFAULT false,
  read_by_admin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_phone_created
  ON public.whatsapp_messages (phone_normalized, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_unread
  ON public.whatsapp_messages (direction, read_by_admin, created_at DESC);

-- Lock down all 4 tables via RLS (only backend service_role bypasses RLS)
ALTER TABLE public.marketing_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketing_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketing_campaign_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_messages ENABLE ROW LEVEL SECURITY;

-- Helper RPC: returns all active admitted student & guardian normalized 10-digit phones
CREATE OR REPLACE FUNCTION public.service_get_admitted_normalized_phones()
RETURNS TABLE (phone_normalized text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
  SELECT DISTINCT right(regexp_replace(p.phone_val, '[^0-9]', '', 'g'), 10) AS phone_normalized
  FROM private.student_private_details spd
  JOIN public.enrollments e
    ON e.student_id = spd.student_id
   AND e.status = 'active'
  CROSS JOIN LATERAL (VALUES (spd.student_phone), (spd.guardian_phone)) AS p(phone_val)
  WHERE p.phone_val IS NOT NULL
    AND length(right(regexp_replace(p.phone_val, '[^0-9]', '', 'g'), 10)) = 10;
$function$;

-- Unified Leads RPC: merges public.marketing_leads + non-admitted ACST applicants,
-- computes live is_admitted (against active enrollments) and is_eligible flags.
CREATE OR REPLACE FUNCTION public.service_list_marketing_leads(
  p_exam text DEFAULT NULL,
  p_class text DEFAULT NULL,
  p_source text DEFAULT NULL,
  p_only_eligible boolean DEFAULT false,
  p_cooldown_days integer DEFAULT 0,
  p_limit integer DEFAULT 500
)
RETURNS TABLE (
  lead_id uuid,
  phone_normalized text,
  phone_intl text,
  full_name text,
  class_level text,
  target_exam text,
  source text,
  consent_given boolean,
  consent_source text,
  consent_given_at timestamptz,
  notes text,
  opted_out boolean,
  manual_excluded boolean,
  is_admitted boolean,
  in_cooldown boolean,
  is_eligible boolean,
  last_campaigned_at timestamptz,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
  WITH admitted_phones AS (
    SELECT phone_normalized FROM public.service_get_admitted_normalized_phones()
  ),
  crm_rows AS (
    SELECT
      ml.id AS lead_id,
      ml.phone_normalized,
      ml.phone_intl,
      ml.full_name,
      ml.class_level,
      ml.target_exam,
      ml.source,
      ml.consent_given,
      ml.consent_source,
      ml.consent_given_at,
      ml.notes,
      ml.opted_out,
      ml.manual_excluded,
      ml.last_campaigned_at,
      ml.created_at,
      0 AS priority_rank,
      false AS acst_admitted_flag
    FROM public.marketing_leads ml
  ),
  acst_raw AS (
    SELECT
      NULL::uuid AS lead_id,
      right(regexp_replace(COALESCE(v.phone_val, ''), '[^0-9]', '', 'g'), 10) AS phone_normalized,
      '+91' || right(regexp_replace(COALESCE(v.phone_val, ''), '[^0-9]', '', 'g'), 10) AS phone_intl,
      d.full_name,
      CASE WHEN a.class_code = 'DR' THEN 'Dropper' ELSE 'Class ' || COALESCE(a.class_code, '') END AS class_level,
      COALESCE(c.category, 'ACST') AS target_exam,
      'acst_registration'::text AS source,
      true AS consent_given,
      'acst_registration'::text AS consent_source,
      a.created_at AS consent_given_at,
      ('App No: ' || COALESCE(a.application_number, ''))::text AS notes,
      false AS opted_out,
      false AS manual_excluded,
      NULL::timestamptz AS last_campaigned_at,
      a.created_at,
      1 AS priority_rank,
      EXISTS (
        SELECT 1
        FROM public.admission_applications aa
        WHERE aa.acst_application_id = a.id
          AND aa.enrolled_student_id IS NOT NULL
      ) AS acst_admitted_flag
    FROM private.acst_applications a
    JOIN private.acst_applicant_details d ON d.application_id = a.id
    LEFT JOIN public.courses c ON c.id = a.course_id
    CROSS JOIN LATERAL (VALUES (d.phone), (d.guardian_phone)) AS v(phone_val)
    WHERE v.phone_val IS NOT NULL
      AND length(right(regexp_replace(COALESCE(v.phone_val, ''), '[^0-9]', '', 'g'), 10)) = 10
  ),
  combined AS (
    SELECT * FROM crm_rows
    UNION ALL
    SELECT * FROM acst_raw
  ),
  deduped AS (
    SELECT DISTINCT ON (phone_normalized)
      lead_id,
      phone_normalized,
      phone_intl,
      full_name,
      class_level,
      target_exam,
      source,
      consent_given,
      consent_source,
      consent_given_at,
      notes,
      opted_out,
      manual_excluded,
      last_campaigned_at,
      created_at,
      acst_admitted_flag
    FROM combined
    ORDER BY phone_normalized, priority_rank ASC, created_at DESC
  ),
  enriched AS (
    SELECT
      d.lead_id,
      d.phone_normalized,
      d.phone_intl,
      d.full_name,
      d.class_level,
      d.target_exam,
      d.source,
      d.consent_given,
      d.consent_source,
      d.consent_given_at,
      d.notes,
      d.opted_out,
      d.manual_excluded,
      (d.acst_admitted_flag OR ap.phone_normalized IS NOT NULL) AS is_admitted,
      (
        COALESCE(p_cooldown_days, 0) > 0
        AND d.last_campaigned_at IS NOT NULL
        AND d.last_campaigned_at > now() - make_interval(days => p_cooldown_days)
      ) AS in_cooldown,
      d.last_campaigned_at,
      d.created_at
    FROM deduped d
    LEFT JOIN admitted_phones ap ON ap.phone_normalized = d.phone_normalized
  )
  SELECT
    e.lead_id,
    e.phone_normalized,
    e.phone_intl,
    e.full_name,
    e.class_level,
    e.target_exam,
    e.source,
    e.consent_given,
    e.consent_source,
    e.consent_given_at,
    e.notes,
    e.opted_out,
    e.manual_excluded,
    e.is_admitted,
    e.in_cooldown,
    (
      e.consent_given
      AND NOT e.opted_out
      AND NOT e.manual_excluded
      AND NOT e.is_admitted
      AND NOT e.in_cooldown
    ) AS is_eligible,
    e.last_campaigned_at,
    e.created_at
  FROM enriched e
  WHERE (p_exam IS NULL OR btrim(p_exam) = '' OR lower(COALESCE(e.target_exam, '')) = lower(btrim(p_exam)))
    AND (p_class IS NULL OR btrim(p_class) = '' OR lower(COALESCE(e.class_level, '')) = lower(btrim(p_class)))
    AND (p_source IS NULL OR btrim(p_source) = '' OR lower(COALESCE(e.source, '')) = lower(btrim(p_source)))
    AND (
      NOT COALESCE(p_only_eligible, false)
      OR (e.consent_given AND NOT e.opted_out AND NOT e.manual_excluded AND NOT e.is_admitted AND NOT e.in_cooldown)
    )
  ORDER BY e.created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 2000));
$function$;

REVOKE ALL ON FUNCTION public.service_get_admitted_normalized_phones() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.service_list_marketing_leads(text, text, text, boolean, integer, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.service_get_admitted_normalized_phones() TO service_role;
GRANT EXECUTE ON FUNCTION public.service_list_marketing_leads(text, text, text, boolean, integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
