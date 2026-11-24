-- Y.K. Classes: show only the fee plan matching the batch selected on the ACST application.
-- Additive replacement of one RPC; does not alter or delete historical records.
BEGIN;

CREATE OR REPLACE FUNCTION public.admin_get_acst_result_by_application_number(
  p_actor_id uuid,
  p_session_id uuid,
  p_application_number text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_result jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active administrator access required.'; END IF;

  SELECT jsonb_build_object(
    'applicationNumber', a.application_number,
    'fullName', d.full_name,
    'guardianName', COALESCE(d.guardian_name, ''),
    'className', cl.class_name,
    'courseName', c.course_name,
    'sessionName', s.session_name,
    'examDate', s.exam_date,
    'marksObtained', r.marks_obtained,
    'totalMarks', r.total_marks,
    'percentage', r.percentage,
    'scholarshipPercentage', COALESCE(sa.discount_percentage, 0),
    'scholarshipDiscountPercentage', COALESCE(sa.discount_percentage, 0),
    'studentPhone', d.phone,
    'guardianPhone', d.guardian_phone,
    'feeOptions', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'batchType', fee.batch_type,
        'baseTuitionPaise', fee.base_tuition_paise,
        'registrationFeePaise', fee.registration_fee_paise,
        'discountPercentage', fee.discount_percentage,
        'discountAmountPaise', fee.discount_amount_paise,
        'finalTuitionPaise', fee.base_tuition_paise - fee.discount_amount_paise,
        'totalPayablePaise', fee.registration_fee_paise + fee.base_tuition_paise - fee.discount_amount_paise
      ) ORDER BY CASE fee.batch_type WHEN 'regular' THEN 1 WHEN 'weekend' THEN 2 ELSE 3 END), '[]'::jsonb)
      FROM (
        SELECT fp.batch_type, fp.tuition_fee_paise AS base_tuition_paise, fp.registration_fee_paise,
          COALESCE(sa.discount_percentage, 0)::numeric AS discount_percentage,
          round(fp.tuition_fee_paise::numeric * COALESCE(sa.discount_percentage, 0) / 100)::bigint AS discount_amount_paise
        FROM public.fee_plans fp
        WHERE fp.course_id = a.course_id
          AND fp.academic_year_id = a.academic_year_id
          AND fp.is_active IS TRUE
          AND EXISTS (
            SELECT 1
            FROM public.batches selected_batch
            WHERE selected_batch.id = a.target_batch_id
              AND selected_batch.course_id = a.course_id
              AND selected_batch.academic_year_id = a.academic_year_id
              AND selected_batch.batch_type = fp.batch_type
          )
      ) fee
    )
  ) INTO v_result
  FROM private.acst_applications a
  JOIN private.acst_applicant_details d ON d.application_id = a.id
  JOIN private.acst_results r ON r.application_id = a.id AND r.session_id = p_session_id AND r.published_at IS NOT NULL
  JOIN private.acst_exam_sessions s ON s.id = r.session_id
  LEFT JOIN public.classes cl ON cl.class_code = a.class_code
  LEFT JOIN public.courses c ON c.id = a.course_id
  LEFT JOIN private.scholarship_awards sa ON sa.acst_result_id = r.id
  WHERE upper(a.application_number) = upper(btrim(p_application_number));

  RETURN jsonb_build_object('success', true, 'found', v_result IS NOT NULL, 'result', v_result);
END;
$function$;


COMMIT;
