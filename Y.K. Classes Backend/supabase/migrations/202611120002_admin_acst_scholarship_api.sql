
-- Y.K. Classes
-- Secure Admin RPCs for ACST Scholarship Management.
-- Private scholarship tables remain private.
-- Only the trusted backend service_role can execute these RPCs.

BEGIN;


-- =========================================================
-- 1. LOAD ACADEMIC YEARS, POLICIES AND SCHOLARSHIP SLABS
-- =========================================================

CREATE OR REPLACE FUNCTION public.admin_get_acst_scholarship(
  p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM private.require_admin_actor(p_actor_id);

  SELECT jsonb_build_object(
    'academicYears',
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', ay.id,
          'label', ay.label,
          'startsOn', ay.starts_on,
          'endsOn', ay.ends_on,
          'isCurrent', ay.is_current,
          'policies',
          COALESCE(
            (
              SELECT jsonb_agg(
                jsonb_build_object(
                  'id', p.id,
                  'version', p.version,
                  'isActive', p.is_active,
                  'createdAt', p.created_at,
                  'updatedAt', p.updated_at,
                  'awardsCount',
                  (
                    SELECT count(*)::integer
                    FROM private.scholarship_awards a
                    WHERE a.policy_id = p.id
                  ),
                  'slabs',
                  COALESCE(
                    (
                      SELECT jsonb_agg(
                        jsonb_build_object(
                          'id', s.id,
                          'minimumPercentage', s.minimum_percentage,
                          'discountPercentage', s.discount_percentage,
                          'isActive', s.is_active
                        )
                        ORDER BY s.minimum_percentage DESC
                      )
                      FROM private.scholarship_slabs s
                      WHERE s.policy_id = p.id
                    ),
                    '[]'::jsonb
                  )
                )
                ORDER BY p.version DESC
              )
              FROM private.scholarship_policies p
              WHERE p.academic_year_id = ay.id
            ),
            '[]'::jsonb
          )
        )
        ORDER BY ay.starts_on DESC
      ),
      '[]'::jsonb
    )
  )
  INTO v_result
  FROM public.academic_years ay;

  RETURN COALESCE(
    v_result,
    jsonb_build_object('academicYears', '[]'::jsonb)
  );
END;
$function$;


-- =========================================================
-- 2. CREATE OR UPDATE A SCHOLARSHIP POLICY
-- =========================================================

CREATE OR REPLACE FUNCTION public.admin_save_acst_scholarship_policy(
  p_actor_id uuid,
  p_academic_year_id uuid,
  p_is_active boolean,
  p_slabs jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_item jsonb;
  v_minimum numeric;
  v_discount numeric;
  v_slab_active boolean;

  v_slab_count integer;
  v_distinct_count integer;
  v_has_floor boolean;

  v_latest_policy_id uuid;
  v_latest_version integer;
  v_latest_has_awards boolean;

  v_target_policy_id uuid;
  v_next_version integer;

  v_policy_created_at timestamptz;
  v_policy_updated_at timestamptz;

  v_result jsonb;
BEGIN

  -- A. Verify the actual active admin.
  PERFORM private.require_admin_actor(p_actor_id);

  IF p_academic_year_id IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'Please select an academic year.';
  END IF;

  IF p_is_active IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'Policy activation status is required.';
  END IF;


  -- B. Validate the incoming slab array.
  IF p_slabs IS NULL OR jsonb_typeof(p_slabs) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'Scholarship slabs must be provided as an array.';
  END IF;

  v_slab_count := jsonb_array_length(p_slabs);

  IF v_slab_count < 1 OR v_slab_count > 20 THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'A policy must contain between 1 and 20 scholarship slabs.';
  END IF;


  -- C. Validate every slab.
  FOR v_item IN
    SELECT value
    FROM jsonb_array_elements(p_slabs) AS items(value)
  LOOP

    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object'
      OR jsonb_typeof(v_item->'minimumPercentage') IS DISTINCT FROM 'number'
      OR jsonb_typeof(v_item->'discountPercentage') IS DISTINCT FROM 'number'
      OR jsonb_typeof(v_item->'isActive') IS DISTINCT FROM 'boolean'
    THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'Each slab requires numeric minimumPercentage, numeric discountPercentage and boolean isActive.';
    END IF;

    v_minimum := (v_item->>'minimumPercentage')::numeric;
    v_discount := (v_item->>'discountPercentage')::numeric;
    v_slab_active := (v_item->>'isActive')::boolean;

    IF v_minimum < 0 OR v_minimum > 100
      OR round(v_minimum, 2) <> v_minimum
    THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'Minimum percentage must be between 0 and 100, with at most two decimal places.';
    END IF;

    IF v_discount < 0 OR v_discount > 100
      OR round(v_discount, 2) <> v_discount
    THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'Discount percentage must be between 0 and 100, with at most two decimal places.';
    END IF;

  END LOOP;


  -- D. Prevent duplicate score thresholds.
  SELECT count(DISTINCT (value->>'minimumPercentage')::numeric)
  INTO v_distinct_count
  FROM jsonb_array_elements(p_slabs) AS items(value);

  IF v_distinct_count <> v_slab_count THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'Duplicate scholarship score thresholds are not allowed.';
  END IF;


  -- E. Require an enabled 0% floor slab.
  SELECT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_slabs) AS items(value)
    WHERE (value->>'minimumPercentage')::numeric = 0
      AND (value->>'isActive')::boolean = true
  )
  INTO v_has_floor;

  IF NOT v_has_floor THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'An enabled 0% minimum slab is required for every scholarship policy.';
  END IF;


  -- F. Lock the academic year to prevent concurrent policy saves.
  PERFORM 1
  FROM public.academic_years ay
  WHERE ay.id = p_academic_year_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'The selected academic year was not found.';
  END IF;


  -- G. Find the latest policy version.
  SELECT p.id, p.version
  INTO v_latest_policy_id, v_latest_version
  FROM private.scholarship_policies p
  WHERE p.academic_year_id = p_academic_year_id
  ORDER BY p.version DESC
  LIMIT 1
  FOR UPDATE;


  -- H. Check whether the latest policy already issued awards.
  IF v_latest_policy_id IS NOT NULL THEN

    SELECT EXISTS (
      SELECT 1
      FROM private.scholarship_awards a
      WHERE a.policy_id = v_latest_policy_id
    )
    INTO v_latest_has_awards;

  ELSE
    v_latest_has_awards := false;
  END IF;


  -- I. Reuse an editable policy if it has no awards.
  -- Otherwise create a new immutable policy version.
  IF v_latest_policy_id IS NOT NULL
    AND NOT v_latest_has_awards
  THEN

    v_target_policy_id := v_latest_policy_id;

    -- Deactivate before changing its slabs.
    UPDATE private.scholarship_policies
    SET
      is_active = false,
      updated_by = p_actor_id
    WHERE id = v_target_policy_id;

    -- Update the actor before deletion because the existing
    -- slab deletion guard validates OLD.updated_by.
    UPDATE private.scholarship_slabs
    SET updated_by = p_actor_id
    WHERE policy_id = v_target_policy_id;

    DELETE FROM private.scholarship_slabs
    WHERE policy_id = v_target_policy_id;

  ELSE

    v_next_version := COALESCE(v_latest_version, 0) + 1;

    INSERT INTO private.scholarship_policies (
      academic_year_id,
      version,
      is_active,
      created_by,
      updated_by
    )
    VALUES (
      p_academic_year_id,
      v_next_version,
      false,
      p_actor_id,
      p_actor_id
    )
    RETURNING id INTO v_target_policy_id;

  END IF;


  -- J. Insert the complete validated slab configuration.
  FOR v_item IN
    SELECT value
    FROM jsonb_array_elements(p_slabs) AS items(value)
  LOOP

    INSERT INTO private.scholarship_slabs (
      policy_id,
      minimum_percentage,
      discount_percentage,
      is_active,
      created_by,
      updated_by
    )
    VALUES (
      v_target_policy_id,
      (v_item->>'minimumPercentage')::numeric,
      (v_item->>'discountPercentage')::numeric,
      (v_item->>'isActive')::boolean,
      p_actor_id,
      p_actor_id
    );

  END LOOP;


  -- K. Activate the requested policy only after all slabs exist.
  -- An older active policy remains untouched when saving an inactive draft.
  IF p_is_active THEN

    UPDATE private.scholarship_policies
    SET
      is_active = false,
      updated_by = p_actor_id
    WHERE academic_year_id = p_academic_year_id
      AND is_active = true
      AND id <> v_target_policy_id;

    UPDATE private.scholarship_policies
    SET
      is_active = true,
      updated_by = p_actor_id
    WHERE id = v_target_policy_id;

  END IF;


  -- L. Return the saved policy and its slabs.
  SELECT
    p.created_at,
    p.updated_at
  INTO
    v_policy_created_at,
    v_policy_updated_at
  FROM private.scholarship_policies p
  WHERE p.id = v_target_policy_id;

  SELECT jsonb_build_object(
    'id', p.id,
    'academicYearId', p.academic_year_id,
    'version', p.version,
    'isActive', p.is_active,
    'createdAt', p.created_at,
    'updatedAt', p.updated_at,
    'awardsCount',
    (
      SELECT count(*)::integer
      FROM private.scholarship_awards a
      WHERE a.policy_id = p.id
    ),
    'slabs',
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', s.id,
            'minimumPercentage', s.minimum_percentage,
            'discountPercentage', s.discount_percentage,
            'isActive', s.is_active
          )
          ORDER BY s.minimum_percentage DESC
        )
        FROM private.scholarship_slabs s
        WHERE s.policy_id = p.id
      ),
      '[]'::jsonb
    )
  )
  INTO v_result
  FROM private.scholarship_policies p
  WHERE p.id = v_target_policy_id;

  RETURN v_result;

END;
$function$;


-- =========================================================
-- 3. RPC PERMISSIONS
-- =========================================================

REVOKE ALL ON FUNCTION
  public.admin_get_acst_scholarship(uuid)
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION
  public.admin_save_acst_scholarship_policy(uuid, uuid, boolean, jsonb)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.admin_get_acst_scholarship(uuid)
TO service_role;

GRANT EXECUTE ON FUNCTION
  public.admin_save_acst_scholarship_policy(uuid, uuid, boolean, jsonb)
TO service_role;


COMMIT;
