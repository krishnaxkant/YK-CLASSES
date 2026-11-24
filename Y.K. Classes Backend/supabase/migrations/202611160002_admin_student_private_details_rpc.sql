-- Admin Students hotfix: read private student contact fields through a restricted
-- public-schema RPC. Do NOT expose the private schema through Supabase API settings.
BEGIN;

CREATE OR REPLACE FUNCTION public.admin_get_student_private_details(
  p_student_ids uuid[]
)
RETURNS TABLE (
  student_id uuid,
  student_email text,
  student_phone text,
  guardian_name text,
  guardian_phone text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT
    d.student_id,
    d.student_email,
    d.student_phone,
    d.guardian_name,
    d.guardian_phone
  FROM private.student_private_details AS d
  WHERE d.student_id = ANY (COALESCE(p_student_ids, ARRAY[]::uuid[]));
$function$;

REVOKE ALL ON FUNCTION public.admin_get_student_private_details(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_student_private_details(uuid[]) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
