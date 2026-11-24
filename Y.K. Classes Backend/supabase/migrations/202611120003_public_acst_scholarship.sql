
CREATE OR REPLACE FUNCTION public.get_public_acst_scholarship()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT COALESCE(
        (
            SELECT pg_catalog.jsonb_build_object(
                'academicYear', ay.label,
                'policyVersion', p.version,
                'slabs',
                COALESCE(
                    (
                        SELECT pg_catalog.jsonb_agg(
                            pg_catalog.jsonb_build_object(
                                'minimumPercentage', s.minimum_percentage,
                                'discountPercentage', s.discount_percentage
                            )
                            ORDER BY s.minimum_percentage DESC
                        )
                        FROM private.scholarship_slabs AS s
                        WHERE s.policy_id = p.id
                          AND s.is_active = true
                    ),
                    '[]'::jsonb
                )
            )
            FROM public.academic_years AS ay
            INNER JOIN private.scholarship_policies AS p
                ON p.academic_year_id = ay.id
            WHERE ay.is_current = true
              AND p.is_active = true
            ORDER BY p.version DESC
            LIMIT 1
        ),
        pg_catalog.jsonb_build_object(
            'academicYear', NULL,
            'policyVersion', NULL,
            'slabs', '[]'::jsonb
        )
    );
$$;

REVOKE ALL ON FUNCTION public.get_public_acst_scholarship()
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_public_acst_scholarship()
TO anon, authenticated, service_role;
