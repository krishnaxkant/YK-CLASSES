
-- Y.K. Classes
-- Add active/inactive support for ACST scholarship slabs.
-- Update automatic award calculation to ignore disabled slabs.
-- Additive migration: preserves existing tables, awards and fee logic.

BEGIN;

-- 1. Add slab enable/disable support.
-- Existing slabs remain enabled by default.
ALTER TABLE private.scholarship_slabs
ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;


-- 2. An active policy must contain an ENABLED 0% floor slab.
-- This ensures students below 50% can receive a valid 0% award.
CREATE OR REPLACE FUNCTION private.validate_scholarship_policy_activation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.is_active AND NOT EXISTS (
    SELECT 1
    FROM private.scholarship_slabs s
    WHERE s.policy_id = NEW.id
      AND s.minimum_percentage = 0
      AND s.is_active = true
  ) THEN
    RAISE EXCEPTION
      'An active scholarship policy must contain an active 0%% minimum slab.';
  END IF;

  RETURN NEW;
END;
$function$;


-- 3. Automatically select the highest ENABLED slab
-- whose minimum percentage is less than or equal to the ACST score.
CREATE OR REPLACE FUNCTION private.assign_acst_scholarship_award()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_academic_year_id uuid;
  v_policy_id uuid;
  v_slab_id uuid;
  v_minimum_percentage numeric(5,2);
  v_discount_percentage numeric(5,2);
BEGIN
  SELECT a.academic_year_id
  INTO v_academic_year_id
  FROM private.acst_applications a
  WHERE a.id = NEW.application_id;

  IF v_academic_year_id IS NULL THEN
    RAISE EXCEPTION
      'ACST application or academic year not found.';
  END IF;

  SELECT
    p.id,
    s.id,
    s.minimum_percentage,
    s.discount_percentage
  INTO
    v_policy_id,
    v_slab_id,
    v_minimum_percentage,
    v_discount_percentage
  FROM private.scholarship_policies p
  JOIN private.scholarship_slabs s
    ON s.policy_id = p.id
  WHERE p.academic_year_id = v_academic_year_id
    AND p.is_active = true
    AND s.is_active = true
    AND s.minimum_percentage <= NEW.percentage
  ORDER BY s.minimum_percentage DESC
  LIMIT 1;

  IF v_policy_id IS NULL THEN
    RAISE EXCEPTION
      'No active scholarship policy/slab found for this ACST academic year and score.';
  END IF;

  INSERT INTO private.scholarship_awards (
    acst_result_id,
    policy_id,
    slab_id,
    score_percentage,
    minimum_percentage_applied,
    discount_percentage
  )
  VALUES (
    NEW.id,
    v_policy_id,
    v_slab_id,
    NEW.percentage,
    v_minimum_percentage,
    v_discount_percentage
  )
  ON CONFLICT (acst_result_id) DO UPDATE
  SET
    policy_id = EXCLUDED.policy_id,
    slab_id = EXCLUDED.slab_id,
    score_percentage = EXCLUDED.score_percentage,
    minimum_percentage_applied = EXCLUDED.minimum_percentage_applied,
    discount_percentage = EXCLUDED.discount_percentage,
    awarded_at = now();

  RETURN NEW;
END;
$function$;


-- 4. Preserve function security permissions.
REVOKE ALL ON FUNCTION
  private.validate_scholarship_policy_activation()
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION
  private.assign_acst_scholarship_award()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  private.validate_scholarship_policy_activation()
TO service_role;

GRANT EXECUTE ON FUNCTION
  private.assign_acst_scholarship_award()
TO service_role;

COMMIT;
