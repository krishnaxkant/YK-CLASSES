-- Phase 2: student lifecycle, fee-only withdrawal access, and admin-reviewed promotion requests.
-- Safe additive migration: preserves students, enrollments, installments, and payment history.
BEGIN;

ALTER TABLE public.students
  ADD COLUMN IF NOT EXISTS portal_access_mode text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz,
  ADD COLUMN IF NOT EXISTS withdrawal_reason text,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz;

DO $$ BEGIN
  ALTER TABLE public.students
    ADD CONSTRAINT students_portal_access_mode_check
    CHECK (portal_access_mode IN ('active', 'fees_only', 'closed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.student_lifecycle_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN ('withdrawn', 'portal_closed', 'promotion_requested', 'promotion_approved', 'promotion_rejected')),
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS student_lifecycle_events_student_created_idx
  ON public.student_lifecycle_events(student_id, created_at DESC);
ALTER TABLE public.student_lifecycle_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.student_lifecycle_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.student_lifecycle_events TO service_role;

CREATE TABLE IF NOT EXISTS public.student_promotion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  from_class_code text NOT NULL REFERENCES public.classes(class_code),
  to_class_code text NOT NULL REFERENCES public.classes(class_code),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  review_note text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  CHECK (from_class_code <> to_class_code OR (from_class_code = 'DR' AND to_class_code = 'DR'))
);
CREATE INDEX IF NOT EXISTS student_promotion_requests_status_idx
  ON public.student_promotion_requests(status, requested_at DESC);
ALTER TABLE public.student_promotion_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.student_promotion_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.student_promotion_requests TO service_role;

-- OTP login RPCs are intentionally not recreated; Student Portal uses DOB-only sign-in.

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
  v_outstanding bigint;
  v_mode text;
  v_now timestamptz := now();
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  IF nullif(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'A withdrawal reason is required.';
  END IF;
  SELECT * INTO v_student FROM public.students WHERE user_id = p_student_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Student not found.'; END IF;
  IF v_student.portal_access_mode = 'closed' THEN RAISE EXCEPTION 'Student portal access is already closed.'; END IF;

  SELECT coalesce(sum(greatest(fi.amount_paise - fi.amount_paid_paise, 0)), 0)::bigint
    INTO v_outstanding
  FROM public.enrollments e
  JOIN public.fee_installments fi ON fi.enrollment_id = e.id
  WHERE e.student_id = p_student_id;
  v_mode := CASE WHEN v_outstanding > 0 THEN 'fees_only' ELSE 'closed' END;

  UPDATE public.enrollments SET status = 'withdrawn', updated_at = v_now
  WHERE student_id = p_student_id AND status = 'active';
  UPDATE public.students SET
    portal_access_mode = v_mode,
    withdrawn_at = v_now,
    withdrawal_reason = left(btrim(p_reason), 500),
    closed_at = CASE WHEN v_mode = 'closed' THEN v_now ELSE NULL END,
    is_active = (v_mode <> 'closed'),
    updated_at = v_now
  WHERE user_id = p_student_id;
  UPDATE public.profiles SET is_active = (v_mode <> 'closed'), updated_at = v_now
  WHERE id = p_student_id;
  INSERT INTO public.student_lifecycle_events(student_id, event_type, actor_user_id, details)
  VALUES (p_student_id, 'withdrawn', p_actor_id, jsonb_build_object(
    'reason', left(btrim(p_reason), 500),
    'outstanding_paise', v_outstanding,
    'portal_access_mode', v_mode
  ));
  RETURN jsonb_build_object(
    'success', true,
    'portalAccessMode', v_mode,
    'outstandingPaise', v_outstanding,
    'message', CASE WHEN v_mode = 'fees_only'
      THEN 'Student withdrawn. Historical dues are preserved and portal access is now limited to Fees.'
      ELSE 'Student withdrawn. No outstanding fee balance remains, so portal login is closed.' END
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_withdraw_student(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_withdraw_student(uuid, uuid, text) TO service_role;

COMMIT;
