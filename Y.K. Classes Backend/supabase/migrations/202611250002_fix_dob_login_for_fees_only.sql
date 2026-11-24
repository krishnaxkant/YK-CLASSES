-- ============================================================================
-- Migration: 202611250002_fix_dob_login_for_fees_only.sql
-- Description: Allow withdrawn students in 'fees_only' mode to sign in via roll + DOB
--              so they can pay their remaining tuition dues. Access permanently closes
--              only after all pending fees are fully cleared (portal_access_mode = 'closed').
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.api_student_login_by_dob(
  p_roll_number text,
  p_date_of_birth date
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_student_id uuid;
  v_auth_email text;
BEGIN
  IF nullif(btrim(p_roll_number), '') IS NULL OR p_date_of_birth IS NULL THEN
    RETURN jsonb_build_object('success', false);
  END IF;

  SELECT s.user_id, l.auth_email
    INTO v_student_id, v_auth_email
  FROM public.students s
  JOIN public.profiles p ON p.id = s.user_id AND p.role = 'student' AND p.is_active IS TRUE
  JOIN private.student_private_details d ON d.student_id = s.user_id
  JOIN private.student_login_lookup l ON l.student_id = s.user_id AND l.roll_number = s.roll_number
  WHERE upper(s.roll_number) = upper(btrim(p_roll_number))
    AND d.date_of_birth = p_date_of_birth
    AND coalesce(s.portal_access_mode, 'active') <> 'closed';

  IF v_student_id IS NULL OR v_auth_email IS NULL THEN
    RETURN jsonb_build_object('success', false);
  END IF;

  RETURN jsonb_build_object('success', true, 'authEmail', v_auth_email);
END;
$function$;

REVOKE ALL ON FUNCTION public.api_student_login_by_dob(text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_student_login_by_dob(text, date) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
