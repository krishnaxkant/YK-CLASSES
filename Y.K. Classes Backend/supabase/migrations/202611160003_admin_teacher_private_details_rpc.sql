-- Private-schema RPC helper for server-side faculty contact lookups.
-- Keep the private schema unexposed; only the backend service_role may execute this function.
BEGIN;

CREATE OR REPLACE FUNCTION public.admin_get_teacher_private_details(
  p_teacher_ids uuid[]
)
RETURNS TABLE (
  teacher_id uuid,
  mobile text,
  contact_email text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT d.teacher_id, d.mobile, d.contact_email
  FROM private.teacher_private_details AS d
  WHERE d.teacher_id = ANY (COALESCE(p_teacher_ids, ARRAY[]::uuid[]));
$function$;

REVOKE ALL ON FUNCTION public.admin_get_teacher_private_details(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_teacher_private_details(uuid[]) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
