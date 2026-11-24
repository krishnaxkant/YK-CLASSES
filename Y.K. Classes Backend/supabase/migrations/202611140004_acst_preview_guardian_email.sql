
CREATE OR REPLACE FUNCTION public.admin_get_acst_session_preview(
    p_actor_id uuid,
    p_session_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_session private.acst_exam_sessions%ROWTYPE;
    v_seat_map jsonb;
    v_assignments jsonb;
    v_issues jsonb;
    v_assigned_count integer := 0;
    v_total_active_seats integer := 0;
    v_available_seats integer := 0;
    v_unassigned_paid integer := 0;
    v_invalid_assignments integer := 0;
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

    SELECT *
    INTO v_session
    FROM private.acst_exam_sessions s
    WHERE s.id = p_session_id
      AND s.status IN ('draft', 'published');

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Exam session not found or is not available for viewing.';
    END IF;

    v_seat_map :=
        public.admin_get_acst_session_seat_map(
            p_actor_id,
            p_session_id
        );

    SELECT COUNT(*)::integer
    INTO v_assigned_count
    FROM private.acst_exam_seat_assignments sa
    WHERE sa.session_id = p_session_id;

    SELECT COALESCE(SUM(
        pg_catalog.jsonb_array_length(
            COALESCE(location_item.value->'seats', '[]'::jsonb)
        )
    ), 0)::integer
    INTO v_total_active_seats
    FROM pg_catalog.jsonb_array_elements(
        COALESCE(v_seat_map->'locations', '[]'::jsonb)
    ) AS location_item(value);

    SELECT COALESCE(SUM(
        (location_item.value->>'availableSeatsCount')::integer
    ), 0)::integer
    INTO v_available_seats
    FROM pg_catalog.jsonb_array_elements(
        COALESCE(v_seat_map->'locations', '[]'::jsonb)
    ) AS location_item(value);

    SELECT COUNT(DISTINCT a.id)::integer
    INTO v_unassigned_paid
    FROM private.acst_applications a
    INNER JOIN private.acst_applicant_details d
        ON d.application_id = a.id
    INNER JOIN private.acst_payment_orders po
        ON po.application_id = a.id
       AND po.status = 'paid'
    WHERE a.test_status = 'registered'
      AND NOT EXISTS (
          SELECT 1
          FROM private.acst_exam_seat_assignments sa
          INNER JOIN private.acst_exam_sessions other_session
              ON other_session.id = sa.session_id
          WHERE sa.application_id = a.id
            AND other_session.status IN ('draft', 'published')
      );

    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'assignmentId', sa.id,
                'applicationId', a.id,
                'applicationNumber', a.application_number,
                'fullName', d.full_name,
                'email', d.email,
                'guardianEmail', d.guardian_email,
                'mobileNumber', d.phone,
                'guardianMobileNumber', d.guardian_phone,
                'classCode', a.class_code,
                'className', cl.class_name,
                'courseName', co.course_name,
                'paymentStatus', po.status,
                'applicationStatus', a.test_status,
                'testDate', a.test_date,
                'seatId', st.id,
                'seatNumber', st.seat_number,
                'floorNumber', loc.floor_number,
                'floorName', fl.floor_name,
                'spaceType', loc.space_type,
                'locationId', loc.id,
                'locationName', loc.display_name,
                'columnNumber', col.column_number,
                'benchNumber', bn.bench_number,
                'benchSide', st.bench_side
            )
            ORDER BY
                loc.floor_number,
                loc.space_type,
                loc.space_number,
                st.seat_number
        ),
        '[]'::jsonb
    )
    INTO v_assignments
    FROM private.acst_exam_seat_assignments sa
    INNER JOIN private.acst_applications a
        ON a.id = sa.application_id
    INNER JOIN private.acst_exam_seats st
        ON st.id = sa.seat_id
    LEFT JOIN private.acst_applicant_details d
        ON d.application_id = a.id
    LEFT JOIN private.acst_payment_orders po
        ON po.application_id = a.id
    LEFT JOIN public.classes cl
        ON cl.class_code = a.class_code
    LEFT JOIN public.courses co
        ON co.id = a.course_id
    LEFT JOIN private.acst_exam_locations loc
        ON loc.id = st.location_id
    LEFT JOIN private.acst_exam_floors fl
        ON fl.floor_number = loc.floor_number
    LEFT JOIN private.acst_exam_columns col
        ON col.id = st.column_id
    LEFT JOIN private.acst_exam_benches bn
        ON bn.id = st.bench_id
    WHERE sa.session_id = p_session_id;

    SELECT COUNT(*)::integer
    INTO v_invalid_assignments
    FROM private.acst_exam_seat_assignments sa
    INNER JOIN private.acst_applications a
        ON a.id = sa.application_id
    INNER JOIN private.acst_exam_seats st
        ON st.id = sa.seat_id
    LEFT JOIN private.acst_applicant_details d
        ON d.application_id = a.id
    LEFT JOIN private.acst_payment_orders po
        ON po.application_id = a.id
    LEFT JOIN private.acst_exam_locations loc
        ON loc.id = st.location_id
    LEFT JOIN private.acst_exam_floors fl
        ON fl.floor_number = loc.floor_number
    WHERE sa.session_id = p_session_id
      AND (
          a.test_status IS DISTINCT FROM 'scheduled'
          OR a.test_date IS DISTINCT FROM v_session.exam_date
          OR po.status IS DISTINCT FROM 'paid'
          OR d.application_id IS NULL
          OR st.is_active IS NOT TRUE
          OR loc.is_active IS NOT TRUE
          OR fl.is_active IS NOT TRUE
      );

    SELECT COALESCE(
        pg_catalog.jsonb_agg(issue),
        '[]'::jsonb
    )
    INTO v_issues
    FROM (
        SELECT
            'No students have been assigned to this exam session.'::text AS issue
        WHERE v_assigned_count = 0

        UNION ALL

        SELECT
            'Venue name is missing.'::text
        WHERE NULLIF(
            pg_catalog.btrim(v_session.venue_name),
            ''
        ) IS NULL

        UNION ALL

        SELECT
            'Venue address is missing.'::text
        WHERE NULLIF(
            pg_catalog.btrim(v_session.venue_address),
            ''
        ) IS NULL

        UNION ALL

        SELECT
            'One or more assignments have invalid payment, applicant status, exam date or physical seat details.'::text
        WHERE v_invalid_assignments > 0
    ) issues;

    RETURN pg_catalog.jsonb_build_object(
        'success', true,

        'session', pg_catalog.jsonb_build_object(
            'id', v_session.id,
            'sessionName', v_session.session_name,
            'academicYearId', v_session.academic_year_id,
            'examDate', v_session.exam_date,
            'reportingTime', v_session.reporting_time,
            'startTime', v_session.start_time,
            'durationMinutes', v_session.duration_minutes,
            'venueName', v_session.venue_name,
            'venueAddress', v_session.venue_address,
            'status', v_session.status
        ),

        'summary', pg_catalog.jsonb_build_object(
            'assignedStudents', v_assigned_count,
            'totalActiveSeats', v_total_active_seats,
            'occupiedSeats', v_assigned_count,
            'availableSeats', v_available_seats,
            'unassignedPaidApplicants', v_unassigned_paid,
            'invalidAssignments', v_invalid_assignments
        ),

        'validationIssues', v_issues,

        'canPublish',
            v_session.status = 'draft'
            AND pg_catalog.jsonb_array_length(v_issues) = 0,

        'locations', COALESCE(
            v_seat_map->'locations',
            '[]'::jsonb
        ),

        'assignments', v_assignments
    );
END;
$function$;
