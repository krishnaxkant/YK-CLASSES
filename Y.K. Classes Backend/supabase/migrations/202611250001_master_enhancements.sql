-- Migration: 202611250001_master_enhancements.sql
-- Modules: Existing student ACST application, resume review status, and student withdrawal active count fix.

BEGIN;

-- 1. Extend private.acst_applications to link to existing students and allow 'portal' source
ALTER TABLE private.acst_applications
  ADD COLUMN IF NOT EXISTS student_id uuid REFERENCES public.students(user_id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS acst_applications_student_idx
  ON private.acst_applications(student_id)
  WHERE student_id IS NOT NULL;

-- Update application_source check constraint
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'private.acst_applications'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%application_source%'
  LOOP
    EXECUTE format('ALTER TABLE private.acst_applications DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE private.acst_applications ADD CONSTRAINT acst_applications_source_check
  CHECK (application_source IN ('website', 'admin', 'portal'));

-- Update created_by check constraint to allow portal submissions without admin actor
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'private.acst_applications'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%created_by%'
  LOOP
    EXECUTE format('ALTER TABLE private.acst_applications DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE private.acst_applications ADD CONSTRAINT acst_applications_created_by_check
  CHECK (
    (application_source IN ('website', 'portal'))
    OR (application_source = 'admin' AND created_by IS NOT NULL)
  );

-- 2. Extend public.payments purpose check to allow 'existing_student_acst'
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%purpose%'
  LOOP
    EXECUTE format('ALTER TABLE public.payments DROP CONSTRAINT %I', c.conname);
  END LOOP;
  ALTER TABLE public.payments ADD CONSTRAINT payments_purpose_reference_check CHECK (
    (purpose::text = 'registration' AND admission_application_id IS NOT NULL AND fee_installment_id IS NULL AND enrollment_id IS NULL)
    OR (purpose::text = 'installment' AND admission_application_id IS NULL AND fee_installment_id IS NOT NULL AND enrollment_id IS NULL)
    OR (purpose::text = 'admission_bundle' AND admission_application_id IS NOT NULL AND fee_installment_id IS NOT NULL AND enrollment_id IS NULL
        AND registration_component_paise >= 0 AND installment_component_paise > 0
        AND amount_paise = registration_component_paise + installment_component_paise)
    OR (purpose::text = 'promotion_registration' AND admission_application_id IS NULL AND fee_installment_id IS NULL
        AND enrollment_id IS NOT NULL AND amount_paise > 0
        AND registration_component_paise = amount_paise AND installment_component_paise = 0)
    OR (purpose::text = 'existing_student_acst' AND fee_installment_id IS NULL AND enrollment_id IS NULL
        AND amount_paise > 0)
  ) NOT VALID;
END $$;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_purpose_reference_check;

-- 3. Extend public.career_resumes with status tracking
ALTER TABLE public.career_resumes
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS status_updated_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS admin_notes text;

DO $$ BEGIN
  ALTER TABLE public.career_resumes ADD CONSTRAINT career_resumes_status_check
    CHECK (status IN ('new', 'under_review', 'shortlisted', 'rejected', 'contacted'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 4. Fix admin_withdraw_student so is_active is set to FALSE upon withdrawal
CREATE OR REPLACE FUNCTION public.admin_withdraw_student(
  p_actor_id uuid,
  p_student_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_student public.students%ROWTYPE;
  v_installment_outstanding bigint;
  v_registration_outstanding bigint;
  v_outstanding bigint;
  v_mode text;
  v_now timestamptz := now();
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access is required.'; END IF;
  IF nullif(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION 'A withdrawal reason is required.'; END IF;
  SELECT * INTO v_student FROM public.students WHERE user_id = p_student_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Student not found.'; END IF;
  IF v_student.portal_access_mode = 'closed' THEN RAISE EXCEPTION 'Student portal access is already closed.'; END IF;

  SELECT coalesce(sum(greatest(fi.amount_paise - fi.amount_paid_paise, 0)), 0)::bigint
    INTO v_installment_outstanding
  FROM public.enrollments e JOIN public.fee_installments fi ON fi.enrollment_id = e.id
  WHERE e.student_id = p_student_id;

  SELECT coalesce(sum(greatest(efs.registration_fee_paise - coalesce(paid.amount_paise, 0), 0)), 0)::bigint
    INTO v_registration_outstanding
  FROM public.enrollments e
  JOIN public.enrollment_fee_summaries efs ON efs.enrollment_id = e.id
  LEFT JOIN LATERAL (
    SELECT coalesce(sum(CASE
      WHEN p.purpose::text = 'promotion_registration' THEN p.amount_paise
      WHEN p.purpose::text = 'admission_bundle' THEN p.registration_component_paise
      WHEN p.purpose::text = 'registration' THEN p.amount_paise
      ELSE 0 END), 0)::bigint AS amount_paise
    FROM public.payments p
    WHERE p.status = 'captured'
      AND ((p.purpose::text = 'promotion_registration' AND p.enrollment_id = e.id)
        OR (p.admission_application_id = e.admission_application_id AND p.purpose::text IN ('registration', 'admission_bundle')))
  ) paid ON true
  WHERE e.student_id = p_student_id;

  v_outstanding := v_installment_outstanding + v_registration_outstanding;
  v_mode := CASE WHEN v_outstanding > 0 THEN 'fees_only' ELSE 'closed' END;

  UPDATE public.enrollments SET status = 'withdrawn', updated_at = v_now
  WHERE student_id = p_student_id AND status = 'active';

  -- When a student is withdrawn, they are NO LONGER an active student.
  -- is_active is set to FALSE so active student counts and reports immediately decrease.
  -- Their portal_access_mode becomes 'fees_only' (if pending dues remain) or 'closed'.
  UPDATE public.students SET
    portal_access_mode = v_mode,
    withdrawn_at = v_now,
    withdrawal_reason = left(btrim(p_reason), 500),
    closed_at = CASE WHEN v_mode = 'closed' THEN v_now ELSE NULL END,
    is_active = FALSE,
    updated_at = v_now
  WHERE user_id = p_student_id;

  UPDATE public.profiles SET is_active = (v_mode <> 'closed'), updated_at = v_now WHERE id = p_student_id;

  INSERT INTO public.student_lifecycle_events(student_id, event_type, actor_user_id, details)
  VALUES (p_student_id, 'withdrawn', p_actor_id, jsonb_build_object(
    'reason', left(btrim(p_reason), 500), 'outstanding_paise', v_outstanding,
    'installment_outstanding_paise', v_installment_outstanding,
    'registration_outstanding_paise', v_registration_outstanding, 'portal_access_mode', v_mode
  ));

  RETURN jsonb_build_object(
    'success', true,
    'portalAccessMode', v_mode,
    'outstandingPaise', v_outstanding,
    'message', CASE WHEN v_mode = 'fees_only'
      THEN 'Student withdrawn. Active student count updated. Historical dues are preserved and portal access is now limited to Fees.'
      ELSE 'Student withdrawn. Active student count updated. No outstanding fee balance remains, so portal login is closed.' END
  );
END;
$function$;

COMMIT;
