
-- Y.K. Classes
-- Replace Evening with Weekend.
-- Support independent Regular and Weekend fee plans
-- for each course and academic year.
--
-- Preserve existing batch IDs and fee-plan IDs.
-- Do not modify enrollment or payment records.

BEGIN;

-- STEP 1: Prevent ambiguous Evening/Weekend combinations.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.batches
        WHERE batch_type IN ('evening', 'weekend')
        GROUP BY course_id, academic_year_id
        HAVING COUNT(*) > 1
    ) THEN
        RAISE EXCEPTION
            'Duplicate Evening/Weekend batches found. Resolve before migration.';
    END IF;

    -- Prevent collision with the existing batch-name UNIQUE constraint.
    IF EXISTS (
        SELECT 1
        FROM public.batches e
        JOIN public.batches w
          ON w.course_id = e.course_id
         AND w.academic_year_id = e.academic_year_id
         AND w.batch_name = 'Weekend Batch'
         AND w.id <> e.id
        WHERE e.batch_type = 'evening'
    ) THEN
        RAISE EXCEPTION
            'Weekend Batch name already exists for an Evening batch course/year.';
    END IF;
END;
$$;

-- STEP 2: Replace the old batch_type constraint.
ALTER TABLE public.batches
    DROP CONSTRAINT IF EXISTS batches_batch_type_check;

-- STEP 3: Convert Evening batches to Weekend.
-- Preserve IDs, dates, course and academic year.
UPDATE public.batches
SET
    batch_type = 'weekend',
    batch_name = CASE
        WHEN batch_name = 'Evening Batch'
        THEN 'Weekend Batch'
        ELSE batch_name
    END,
    updated_at = NOW()
WHERE batch_type = 'evening';

-- STEP 4: Allow only Regular and Weekend (or NULL).
ALTER TABLE public.batches
    ADD CONSTRAINT batches_batch_type_check
    CHECK (
        batch_type IS NULL
        OR batch_type IN ('regular', 'weekend')
    );

COMMENT ON COLUMN public.batches.batch_type IS
    'Batch type: regular or weekend. NULL is allowed for legacy/custom batches.';

-- STEP 5: Add batch_type to fee plans.
ALTER TABLE public.fee_plans
    ADD COLUMN IF NOT EXISTS batch_type TEXT;

-- Existing fee plans default to Regular.
UPDATE public.fee_plans
SET batch_type = 'regular'
WHERE batch_type IS NULL;

ALTER TABLE public.fee_plans
    ALTER COLUMN batch_type SET DEFAULT 'regular',
    ALTER COLUMN batch_type SET NOT NULL;

-- STEP 6: Validate fee-plan batch types.
ALTER TABLE public.fee_plans
    DROP CONSTRAINT IF EXISTS fee_plans_batch_type_check;

ALTER TABLE public.fee_plans
    ADD CONSTRAINT fee_plans_batch_type_check
    CHECK (batch_type IN ('regular', 'weekend'));

-- STEP 7: Remove old one-plan-per-course/year restriction.
-- Foreign keys reference fee_plans.id, so they remain intact.
ALTER TABLE public.fee_plans
    DROP CONSTRAINT IF EXISTS
    fee_plans_course_id_academic_year_id_key;

-- STEP 8: Allow one fee plan per course/year/batch type.
CREATE UNIQUE INDEX IF NOT EXISTS
    fee_plans_course_year_batch_type_uidx
ON public.fee_plans (
    course_id,
    academic_year_id,
    batch_type
);

COMMENT ON COLUMN public.fee_plans.batch_type IS
    'Fee plan type: regular or weekend.';

COMMIT;
