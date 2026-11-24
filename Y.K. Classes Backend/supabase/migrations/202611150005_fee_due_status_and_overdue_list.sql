-- Fee Management: future unpaid installments are Upcoming; list only overdue students.
-- The report retains whole-ledger totals while the student lists show actionable overdue balances.
BEGIN;
CREATE OR REPLACE FUNCTION public.admin_get_fee_management_report(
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
    v_academic_year_label text;
    v_result jsonb;
BEGIN
    -- The backend service role is the only role allowed to execute this RPC.
    -- Also verify the requesting identity is an active administrator.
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

    -- If the client has not supplied a year, use the current academic year.
    IF v_academic_year_id IS NULL THEN
        SELECT ay.id, ay.label
        INTO v_academic_year_id, v_academic_year_label
        FROM public.academic_years ay
        WHERE ay.is_current IS TRUE
        ORDER BY ay.starts_on DESC
        LIMIT 1;
    ELSE
        SELECT ay.label
        INTO v_academic_year_label
        FROM public.academic_years ay
        WHERE ay.id = v_academic_year_id;
    END IF;

    IF v_academic_year_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'success', true,
            'academicYearId', NULL,
            'academicYearLabel', NULL,
            'summary', pg_catalog.jsonb_build_object(
                'studentCount', 0,
                'registrationFeeTotalPaise', 0,
                'registrationFeeCollectedPaise', 0,
                'registrationFeePendingPaise', 0,
                'tuitionFeeTotalPaise', 0,
                'tuitionFeeCollectedPaise', 0,
                'tuitionFeePendingPaise', 0,
                'totalFeePaise', 0,
                'totalCollectedPaise', 0,
                'totalPendingPaise', 0,
                'completedInstallments', 0,
                'pendingInstallments', 0
            ),
            'courses', '[]'::jsonb
        );
    END IF;

    IF v_academic_year_label IS NULL THEN
        RAISE EXCEPTION 'The selected academic year was not found.';
    END IF;

    WITH enrollment_data AS (
        SELECT
            e.id AS enrollment_id,
            e.student_id,
            e.course_id,
            e.academic_year_id,
            e.status::text AS enrollment_status,
            e.enrolled_at,
            c.class_code,
            cl.class_name,
            c.course_name,
            c.category,
            b.id AS batch_id,
            b.batch_name,
            b.batch_type,
            s.roll_number,
            COALESCE(
                NULLIF(pg_catalog.btrim(p.full_name), ''),
                'Student name unavailable'
            ) AS student_name,
            spd.student_email,
            spd.student_phone,

            COALESCE(
                efs.registration_fee_paise,
                fp.registration_fee_paise,
                aa.registration_fee_paise,
                0
            )::bigint AS registration_fee_total_paise,

            COALESCE(registration_payment.paid_paise, 0)::bigint
                AS registration_fee_paid_paise,

            COALESCE(
                efs.final_tuition_paise,
                fp.tuition_fee_paise,
                0
            )::bigint AS tuition_fee_total_paise,

            COALESCE(efs.base_tuition_paise, fp.tuition_fee_paise, 0)::bigint
                AS base_tuition_paise,

            COALESCE(efs.discount_amount_paise, 0)::bigint
                AS tuition_discount_paise,

            COALESCE(installment_data.tuition_paid_paise, 0)::bigint
                AS tuition_fee_paid_paise,

            CASE
                WHEN COALESCE(installment_data.installment_count, 0) > 0
                    THEN COALESCE(installment_data.tuition_pending_paise, 0)::bigint
                ELSE GREATEST(
                    COALESCE(efs.final_tuition_paise, fp.tuition_fee_paise, 0)
                    - COALESCE(installment_data.tuition_paid_paise, 0),
                    0
                )::bigint
            END AS tuition_fee_pending_paise,

            COALESCE(installment_data.tuition_upcoming_paise, 0)::bigint AS tuition_fee_upcoming_paise,

            COALESCE(installment_data.installments, '[]'::jsonb)
                AS installments,

            COALESCE(installment_data.completed_installments, 0)::integer
                AS completed_installments,

            COALESCE(installment_data.pending_installments, 0)::integer
                AS pending_installments,
            COALESCE(installment_data.upcoming_installments, 0)::integer
                AS upcoming_installments

        FROM public.enrollments e
        INNER JOIN public.students s
            ON s.user_id = e.student_id
        INNER JOIN public.profiles p
            ON p.id = s.user_id
        INNER JOIN public.courses c
            ON c.id = e.course_id
        LEFT JOIN public.classes cl
            ON cl.class_code = c.class_code
        LEFT JOIN public.batches b
            ON b.id = e.batch_id
        LEFT JOIN public.admission_applications aa
            ON aa.id = e.admission_application_id
        LEFT JOIN public.fee_plans fp
            ON fp.id = e.fee_plan_id
        LEFT JOIN public.enrollment_fee_summaries efs
            ON efs.enrollment_id = e.id
        LEFT JOIN private.student_private_details spd
            ON spd.student_id = e.student_id

        LEFT JOIN LATERAL (
            SELECT
                COALESCE(pg_catalog.sum(
                    CASE WHEN pay.purpose::text = 'admission_bundle'
                         THEN pay.registration_component_paise ELSE pay.amount_paise END
                ), 0)::bigint AS paid_paise
            FROM public.payments pay
            WHERE pay.admission_application_id = e.admission_application_id
              AND pay.purpose::text IN ('registration', 'admission_bundle')
              AND pay.status::text = 'captured'
              AND (pay.signature_verified IS TRUE OR pay.gateway = 'cash')
        ) registration_payment ON TRUE

        LEFT JOIN LATERAL (
            SELECT
                COALESCE(
                    pg_catalog.sum(fi.amount_paid_paise),
                    0
                )::bigint AS tuition_paid_paise,

                pg_catalog.count(*)::integer AS installment_count,

                COALESCE(
                    pg_catalog.sum(
                        CASE
                            WHEN fi.status::text = 'waived' OR fi.due_date > (now() AT TIME ZONE 'Asia/Kolkata')::date THEN 0
                            ELSE GREATEST(fi.amount_paise - fi.amount_paid_paise, 0)
                        END
                    ),
                    0
                )::bigint AS tuition_pending_paise,

                COALESCE(
                    pg_catalog.sum(CASE
                        WHEN fi.status::text = 'waived' OR fi.due_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date THEN 0
                        ELSE GREATEST(fi.amount_paise - fi.amount_paid_paise, 0)
                    END), 0
                )::bigint AS tuition_upcoming_paise,

                COALESCE(
                    pg_catalog.count(*) FILTER (
                        WHERE fi.status::text <> 'waived'
                          AND (
                              fi.status::text = 'paid'
                              OR fi.amount_paid_paise >= fi.amount_paise
                          )
                    ),
                    0
                )::integer AS completed_installments,

                COALESCE(
                    pg_catalog.count(*) FILTER (
                        WHERE fi.status::text <> 'waived'
                          AND fi.amount_paid_paise < fi.amount_paise
                          AND fi.due_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date
                    ),
                    0
                )::integer AS pending_installments,

                COALESCE(
                    pg_catalog.count(*) FILTER (
                        WHERE fi.status::text <> 'waived'
                          AND fi.amount_paid_paise < fi.amount_paise
                          AND fi.due_date > (now() AT TIME ZONE 'Asia/Kolkata')::date
                    ), 0
                )::integer AS upcoming_installments,

                COALESCE(
                    pg_catalog.jsonb_agg(
                        pg_catalog.jsonb_build_object(
                            'id', fi.id,
                            'installmentNumber', fi.installment_number,
                            'label', fi.label,
                            'amountPaise', fi.amount_paise,
                            'paidPaise', fi.amount_paid_paise,
                            'pendingPaise', CASE
                                WHEN fi.status::text = 'waived' THEN 0
                                ELSE GREATEST(
                                    fi.amount_paise - fi.amount_paid_paise,
                                    0
                                )
                            END,
                            'dueDate', fi.due_date,
                            'status', CASE
                                WHEN fi.status::text = 'waived' THEN 'waived'
                                WHEN fi.status::text = 'paid'
                                  OR fi.amount_paid_paise >= fi.amount_paise THEN 'paid'
                                WHEN fi.amount_paid_paise > 0 THEN 'partially_paid'
                                WHEN fi.due_date > (now() AT TIME ZONE 'Asia/Kolkata')::date THEN 'upcoming'
                                ELSE 'pending'
                            END
                        )
                        ORDER BY fi.installment_number
                    ),
                    '[]'::jsonb
                ) AS installments
            FROM public.fee_installments fi
            WHERE fi.enrollment_id = e.id
        ) installment_data ON TRUE

        WHERE e.academic_year_id = v_academic_year_id
    ),
    summary_data AS (
        SELECT
            pg_catalog.count(*)::integer AS student_count,
            COALESCE(pg_catalog.sum(registration_fee_total_paise), 0)::bigint
                AS registration_fee_total_paise,
            COALESCE(pg_catalog.sum(registration_fee_paid_paise), 0)::bigint
                AS registration_fee_collected_paise,
            COALESCE(pg_catalog.sum(tuition_fee_total_paise), 0)::bigint
                AS tuition_fee_total_paise,
            COALESCE(pg_catalog.sum(tuition_fee_paid_paise), 0)::bigint
                AS tuition_fee_collected_paise,
            COALESCE(pg_catalog.sum(tuition_fee_pending_paise), 0)::bigint
                AS tuition_fee_pending_paise,
            COALESCE(pg_catalog.sum(tuition_fee_upcoming_paise), 0)::bigint
                AS tuition_fee_upcoming_paise,
            COALESCE(pg_catalog.sum(completed_installments), 0)::integer
                AS completed_installments,
            COALESCE(pg_catalog.sum(pending_installments), 0)::integer
                AS pending_installments,
            COALESCE(pg_catalog.sum(upcoming_installments), 0)::integer
                AS upcoming_installments
        FROM enrollment_data
    ),
    course_data AS (
        SELECT COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'courseId', c.id,
                    'classCode', c.class_code,
                    'className', cl.class_name,
                    'courseName', c.course_name,
                    'category', c.category,
                    'isActive', c.is_active,

                    'regularStudents', COALESCE((
                        SELECT pg_catalog.jsonb_agg(
                            ed.student_json
                            ORDER BY ed.student_name, ed.roll_number
                        )
                        FROM (
                            SELECT
                                ed.student_name,
                                ed.roll_number,
                                pg_catalog.jsonb_build_object(
                                    'enrollmentId', ed.enrollment_id,
                                    'studentId', ed.student_id,
                                    'studentName', ed.student_name,
                                    'rollNumber', ed.roll_number,
                                    'studentEmail', ed.student_email,
                                    'studentPhone', ed.student_phone,
                                    'batchName', ed.batch_name,
                                    'enrollmentStatus', ed.enrollment_status,
                                    'enrolledAt', ed.enrolled_at,
                                    'registrationFeeTotalPaise', ed.registration_fee_total_paise,
                                    'registrationFeePaidPaise', ed.registration_fee_paid_paise,
                                    'registrationFeePendingPaise', GREATEST(
                                        ed.registration_fee_total_paise - ed.registration_fee_paid_paise,
                                        0
                                    ),
                                    'tuitionFeeBasePaise', ed.base_tuition_paise,
                                    'tuitionDiscountPaise', ed.tuition_discount_paise,
                                    'tuitionFeeTotalPaise', ed.tuition_fee_total_paise,
                                    'tuitionFeePaidPaise', ed.tuition_fee_paid_paise,
                                    'tuitionFeePendingPaise', ed.tuition_fee_pending_paise,
                                    'tuitionFeeUpcomingPaise', ed.tuition_fee_upcoming_paise,
                                    'completedInstallments', ed.completed_installments,
                                    'pendingInstallments', ed.pending_installments,
                                    'upcomingInstallments', ed.upcoming_installments,
                                    'installments', ed.installments
                                ) AS student_json
                            FROM enrollment_data ed
                            WHERE ed.course_id = c.id
                              AND ed.batch_type = 'regular'
                              AND (GREATEST(ed.registration_fee_total_paise - ed.registration_fee_paid_paise, 0) > 0 OR EXISTS (SELECT 1 FROM public.fee_installments overdue WHERE overdue.enrollment_id = ed.enrollment_id AND overdue.status::text <> 'waived' AND overdue.due_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date AND overdue.amount_paid_paise < overdue.amount_paise) OR (ed.completed_installments = 0 AND ed.pending_installments = 0 AND ed.upcoming_installments = 0 AND ed.tuition_fee_pending_paise > 0))
                        ) ed
                    ), '[]'::jsonb),

                    'weekendStudents', COALESCE((
                        SELECT pg_catalog.jsonb_agg(
                            ed.student_json
                            ORDER BY ed.student_name, ed.roll_number
                        )
                        FROM (
                            SELECT
                                ed.student_name,
                                ed.roll_number,
                                pg_catalog.jsonb_build_object(
                                    'enrollmentId', ed.enrollment_id,
                                    'studentId', ed.student_id,
                                    'studentName', ed.student_name,
                                    'rollNumber', ed.roll_number,
                                    'studentEmail', ed.student_email,
                                    'studentPhone', ed.student_phone,
                                    'batchName', ed.batch_name,
                                    'enrollmentStatus', ed.enrollment_status,
                                    'enrolledAt', ed.enrolled_at,
                                    'registrationFeeTotalPaise', ed.registration_fee_total_paise,
                                    'registrationFeePaidPaise', ed.registration_fee_paid_paise,
                                    'registrationFeePendingPaise', GREATEST(
                                        ed.registration_fee_total_paise - ed.registration_fee_paid_paise,
                                        0
                                    ),
                                    'tuitionFeeBasePaise', ed.base_tuition_paise,
                                    'tuitionDiscountPaise', ed.tuition_discount_paise,
                                    'tuitionFeeTotalPaise', ed.tuition_fee_total_paise,
                                    'tuitionFeePaidPaise', ed.tuition_fee_paid_paise,
                                    'tuitionFeePendingPaise', ed.tuition_fee_pending_paise,
                                    'tuitionFeeUpcomingPaise', ed.tuition_fee_upcoming_paise,
                                    'completedInstallments', ed.completed_installments,
                                    'pendingInstallments', ed.pending_installments,
                                    'upcomingInstallments', ed.upcoming_installments,
                                    'installments', ed.installments
                                ) AS student_json
                            FROM enrollment_data ed
                            WHERE ed.course_id = c.id
                              AND ed.batch_type = 'weekend'
                              AND (GREATEST(ed.registration_fee_total_paise - ed.registration_fee_paid_paise, 0) > 0 OR EXISTS (SELECT 1 FROM public.fee_installments overdue WHERE overdue.enrollment_id = ed.enrollment_id AND overdue.status::text <> 'waived' AND overdue.due_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date AND overdue.amount_paid_paise < overdue.amount_paise) OR (ed.completed_installments = 0 AND ed.pending_installments = 0 AND ed.upcoming_installments = 0 AND ed.tuition_fee_pending_paise > 0))
                        ) ed
                    ), '[]'::jsonb),

                    'unassignedBatchStudents', COALESCE((
                        SELECT pg_catalog.jsonb_agg(
                            pg_catalog.jsonb_build_object(
                                'enrollmentId', ed.enrollment_id,
                                'studentId', ed.student_id,
                                'studentName', ed.student_name,
                                'rollNumber', ed.roll_number,
                                'batchName', ed.batch_name,
                                'enrollmentStatus', ed.enrollment_status,
                                'registrationFeeTotalPaise', ed.registration_fee_total_paise,
                                'registrationFeePaidPaise', ed.registration_fee_paid_paise,
                                'registrationFeePendingPaise', GREATEST(
                                    ed.registration_fee_total_paise - ed.registration_fee_paid_paise,
                                    0
                                ),
                                'tuitionFeeTotalPaise', ed.tuition_fee_total_paise,
                                'tuitionFeePaidPaise', ed.tuition_fee_paid_paise,
                                'tuitionFeePendingPaise', ed.tuition_fee_pending_paise,
                                'tuitionFeeUpcomingPaise', ed.tuition_fee_upcoming_paise,
                                'pendingInstallments', ed.pending_installments,
                                'upcomingInstallments', ed.upcoming_installments,
                                'installments', ed.installments
                            )
                            ORDER BY ed.student_name, ed.roll_number
                        )
                        FROM enrollment_data ed
                        WHERE ed.course_id = c.id
                          AND ed.batch_type IS DISTINCT FROM 'regular'
                          AND ed.batch_type IS DISTINCT FROM 'weekend'
                          AND (GREATEST(ed.registration_fee_total_paise - ed.registration_fee_paid_paise, 0) > 0 OR EXISTS (SELECT 1 FROM public.fee_installments overdue WHERE overdue.enrollment_id = ed.enrollment_id AND overdue.status::text <> 'waived' AND overdue.due_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date AND overdue.amount_paid_paise < overdue.amount_paise) OR (ed.completed_installments = 0 AND ed.pending_installments = 0 AND ed.upcoming_installments = 0 AND ed.tuition_fee_pending_paise > 0))
                    ), '[]'::jsonb)
                )
                ORDER BY cl.sort_order, c.course_name
            ),
            '[]'::jsonb
        ) AS courses
        FROM public.courses c
        LEFT JOIN public.classes cl
            ON cl.class_code = c.class_code
    )
    SELECT pg_catalog.jsonb_build_object(
        'success', true,
        'academicYearId', v_academic_year_id,
        'academicYearLabel', v_academic_year_label,
        'summary', pg_catalog.jsonb_build_object(
            'studentCount', sd.student_count,
            'registrationFeeTotalPaise', sd.registration_fee_total_paise,
            'registrationFeeCollectedPaise', sd.registration_fee_collected_paise,
            'registrationFeePendingPaise', GREATEST(
                sd.registration_fee_total_paise - sd.registration_fee_collected_paise,
                0
            ),
            'tuitionFeeTotalPaise', sd.tuition_fee_total_paise,
            'tuitionFeeCollectedPaise', sd.tuition_fee_collected_paise,
            'tuitionFeePendingPaise', sd.tuition_fee_pending_paise,
            'tuitionFeeUpcomingPaise', sd.tuition_fee_upcoming_paise,
            'totalFeePaise',
                sd.registration_fee_total_paise + sd.tuition_fee_total_paise,
            'totalCollectedPaise',
                sd.registration_fee_collected_paise + sd.tuition_fee_collected_paise,
            'totalPendingPaise',
                GREATEST(
                    sd.registration_fee_total_paise - sd.registration_fee_collected_paise,
                    0
                ) + sd.tuition_fee_pending_paise,
            'completedInstallments', sd.completed_installments,
            'pendingInstallments', sd.pending_installments,
            'upcomingInstallments', sd.upcoming_installments,
            'totalUpcomingPaise', sd.tuition_fee_upcoming_paise
        ),
        'courses', cd.courses
    )
    INTO v_result
    FROM summary_data sd
    CROSS JOIN course_data cd;

    RETURN v_result;
END;
$function$;
COMMIT;
