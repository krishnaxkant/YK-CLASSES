
BEGIN;

CREATE OR REPLACE FUNCTION public.get_public_acst_result(
  p_session_id uuid,
  p_application_number text,
  p_date_of_birth date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_application_id uuid;
  v_result record;
BEGIN
  IF p_session_id IS NULL OR p_date_of_birth IS NULL
     OR nullif(pg_catalog.btrim(coalesce(p_application_number, '')), '') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT a.id
  INTO v_application_id
  FROM private.acst_applications a
  JOIN private.acst_applicant_details d
    ON d.application_id = a.id
  WHERE pg_catalog.upper(a.application_number) =
        pg_catalog.upper(pg_catalog.btrim(p_application_number))
    AND d.date_of_birth = p_date_of_birth
  LIMIT 1;

  IF v_application_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT
    r.session_id,
    r.marks_obtained,
    r.total_marks,
    r.percentage,
    r.published_at,
    a.application_number,
    a.course_id,
    a.academic_year_id,
    d.full_name,
    a.class_code,
    cl.class_name,
    c.course_name,
    s.session_name,
    s.exam_date,
    sa.discount_percentage AS scholarship_discount_percentage
  INTO v_result
  FROM private.acst_results r
  JOIN private.acst_applications a
    ON a.id = r.application_id
  JOIN private.acst_applicant_details d
    ON d.application_id = a.id
  JOIN private.acst_exam_sessions s
    ON s.id = r.session_id
  LEFT JOIN public.classes cl
    ON cl.class_code = a.class_code
  LEFT JOIN public.courses c
    ON c.id = a.course_id
  LEFT JOIN private.scholarship_awards sa
    ON sa.acst_result_id = r.id
  WHERE r.application_id = v_application_id
    AND r.published_at IS NOT NULL;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unavailable');
  END IF;

  IF v_result.session_id <> p_session_id THEN
    RETURN pg_catalog.jsonb_build_object('status', 'wrong_phase');
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'found',
    'result',
    pg_catalog.jsonb_build_object(
      'applicationNumber', v_result.application_number,
      'fullName', v_result.full_name,
      'className', v_result.class_name,
      'courseName', v_result.course_name,
      'sessionName', v_result.session_name,
      'examDate', v_result.exam_date,
      'marksObtained', v_result.marks_obtained,
      'totalMarks', v_result.total_marks,
      'percentage', v_result.percentage,
      'scholarshipDiscountPercentage',
        v_result.scholarship_discount_percentage,

      'feeOptions',
      (
        SELECT COALESCE(
          pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'batchType', fee.batch_type,
              'baseTuitionPaise', fee.base_tuition_paise,
              'registrationFeePaise', fee.registration_fee_paise,
              'discountPercentage', fee.discount_percentage,
              'discountAmountPaise', fee.discount_amount_paise,
              'finalTuitionPaise',
                fee.base_tuition_paise - fee.discount_amount_paise,
              'totalPayablePaise',
                fee.registration_fee_paise
                + fee.base_tuition_paise
                - fee.discount_amount_paise
            )
            ORDER BY CASE fee.batch_type
              WHEN 'regular' THEN 1
              WHEN 'weekend' THEN 2
              ELSE 3
            END
          ),
          '[]'::jsonb
        )
        FROM (
          SELECT
            fp.batch_type,
            fp.tuition_fee_paise AS base_tuition_paise,
            fp.registration_fee_paise,
            COALESCE(
              v_result.scholarship_discount_percentage, 0
            )::numeric AS discount_percentage,
            pg_catalog.round(
              fp.tuition_fee_paise::numeric
              * COALESCE(
                  v_result.scholarship_discount_percentage, 0
                ) / 100
            )::bigint AS discount_amount_paise
          FROM public.fee_plans fp
          WHERE fp.course_id = v_result.course_id
            AND fp.academic_year_id = v_result.academic_year_id
            AND fp.is_active IS TRUE
        ) fee
      )
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_public_acst_result(uuid, text, date)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_public_acst_result(uuid, text, date)
  TO service_role;

COMMIT;
