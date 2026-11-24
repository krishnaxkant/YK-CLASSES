-- Add guardian mobile numbers to the admin fee-management report.
-- The private student details table remains inaccessible to browser clients.
BEGIN;

CREATE OR REPLACE FUNCTION public.admin_get_fee_management_guardian_phones(
    p_actor_id uuid,
    p_academic_year_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_academic_year_id uuid;
    v_result jsonb;
BEGIN
    IF p_actor_id IS NULL OR NOT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = p_actor_id
          AND p.role = 'admin'
          AND p.is_active IS TRUE
    ) THEN
        RAISE EXCEPTION 'Active administrator access required.';
    END IF;

    v_academic_year_id := p_academic_year_id;

    IF v_academic_year_id IS NULL THEN
        SELECT ay.id
        INTO v_academic_year_id
        FROM public.academic_years ay
        WHERE ay.is_current IS TRUE
        ORDER BY ay.starts_on DESC
        LIMIT 1;
    END IF;

    IF v_academic_year_id IS NULL THEN
        RETURN '{}'::jsonb;
    END IF;

    SELECT COALESCE(
        pg_catalog.jsonb_object_agg(
            e.student_id::text,
            d.guardian_phone
        ),
        '{}'::jsonb
    )
    INTO v_result
    FROM public.enrollments e
    INNER JOIN private.student_private_details d
        ON d.student_id = e.student_id
    WHERE e.academic_year_id = v_academic_year_id;

    RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_get_fee_management_guardian_phones(uuid, uuid)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_get_fee_management_guardian_phones(uuid, uuid)
TO service_role;

COMMIT;
