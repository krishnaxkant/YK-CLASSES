-- Y.K. Classes ACST lifecycle and annual archive support.
-- Additive only: completed sessions and historical payments/applications are preserved.
-- Annual year: 1 April through 31 March; label is the year in which the period starts.

BEGIN;

ALTER TABLE private.acst_exam_sessions
  ADD COLUMN IF NOT EXISTS is_completed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS completion_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS completion_notice_shown_at timestamptz;

CREATE TABLE IF NOT EXISTS private.acst_exam_seat_assignment_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  original_assignment_id uuid NOT NULL UNIQUE,
  session_id uuid NOT NULL REFERENCES private.acst_exam_sessions(id) ON DELETE RESTRICT,
  application_id uuid NOT NULL REFERENCES private.acst_applications(id) ON DELETE RESTRICT,
  seat_id uuid NOT NULL,
  assigned_by uuid REFERENCES public.profiles(id),
  assigned_at timestamptz NOT NULL,
  seat_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  archived_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS acst_exam_seat_assignment_history_session_idx
  ON private.acst_exam_seat_assignment_history(session_id, application_id);

CREATE TABLE IF NOT EXISTS private.acst_annual_history (
  acst_year integer PRIMARY KEY,
  period_start date NOT NULL,
  period_end date NOT NULL,
  analytics_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  funds_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  archived_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT acst_annual_history_period_check
    CHECK (period_end = (period_start + interval '1 year' - interval '1 day')::date)
);

ALTER TABLE private.acst_exam_seat_assignment_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.acst_annual_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.acst_exam_seat_assignment_history FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE private.acst_annual_history FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.acst_exam_seat_assignment_history TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.acst_annual_history TO service_role;
GRANT USAGE ON SCHEMA private TO service_role;

-- Called by the backend worker and before an admin opens ACST session management.
-- It snapshots assignment/seat details and marks sessions completed. Original assignment rows
-- remain as audit references for notification history and downstream joins.
CREATE OR REPLACE FUNCTION public.service_process_acst_session_completions()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_session record;
  v_archived_count integer;
  v_completed_count integer := 0;
  v_local_now timestamp without time zone := (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata');
BEGIN
  FOR v_session IN
    SELECT s.*
    FROM private.acst_exam_sessions s
    WHERE s.status = 'published'
      AND s.is_completed IS NOT TRUE
      AND (s.exam_date + s.start_time + pg_catalog.make_interval(mins => s.duration_minutes)) < v_local_now
    ORDER BY s.exam_date, s.start_time
    FOR UPDATE SKIP LOCKED
  LOOP
    INSERT INTO private.acst_exam_seat_assignment_history (
      original_assignment_id,
      session_id,
      application_id,
      seat_id,
      assigned_by,
      assigned_at,
      seat_snapshot
    )
    SELECT
      sa.id,
      sa.session_id,
      sa.application_id,
      sa.seat_id,
      sa.assigned_by,
      sa.assigned_at,
      pg_catalog.jsonb_build_object(
        'seatNumber', st.seat_number,
        'benchSide', st.bench_side,
        'columnNumber', col.column_number,
        'benchNumber', bn.bench_number,
        'floorNumber', loc.floor_number,
        'floorName', fl.floor_name,
        'spaceType', loc.space_type,
        'locationName', loc.display_name
      )
    FROM private.acst_exam_seat_assignments sa
    LEFT JOIN private.acst_exam_seats st ON st.id = sa.seat_id
    LEFT JOIN private.acst_exam_columns col ON col.id = st.column_id
    LEFT JOIN private.acst_exam_benches bn ON bn.id = st.bench_id
    LEFT JOIN private.acst_exam_locations loc ON loc.id = st.location_id
    LEFT JOIN private.acst_exam_floors fl ON fl.floor_number = loc.floor_number
    WHERE sa.session_id = v_session.id
    ON CONFLICT (original_assignment_id) DO NOTHING;

    SELECT pg_catalog.count(*)::integer
      INTO v_archived_count
      FROM private.acst_exam_seat_assignment_history h
     WHERE h.session_id = v_session.id;

    UPDATE private.acst_exam_sessions
       SET is_completed = true,
           completed_at = pg_catalog.now(),
           completion_snapshot = pg_catalog.jsonb_build_object(
             'sessionId', v_session.id,
             'sessionName', v_session.session_name,
             'examDate', v_session.exam_date,
             'reportingTime', v_session.reporting_time,
             'startTime', v_session.start_time,
             'durationMinutes', v_session.duration_minutes,
             'venueName', v_session.venue_name,
             'venueAddress', v_session.venue_address,
             'assignedStudentsArchived', v_archived_count,
             'archivedAt', pg_catalog.now()
           ),
           updated_at = pg_catalog.now()
     WHERE id = v_session.id;

    -- Keep the original assignment rows as immutable audit references for the
    -- notification outbox. The completed flag removes the session from the
    -- active management view; the history copy remains the reporting source.

    v_completed_count := v_completed_count + 1;
  END LOOP;

  RETURN v_completed_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.service_process_acst_session_completions()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_process_acst_session_completions()
  TO service_role;

-- Keep the existing list RPC shape and add completion metadata for the Admin UI.
CREATE OR REPLACE FUNCTION public.admin_list_acst_exam_sessions(p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_sessions jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', s.id,
        'sessionName', s.session_name,
        'academicYearId', s.academic_year_id,
        'examDate', s.exam_date,
        'reportingTime', s.reporting_time,
        'startTime', s.start_time,
        'durationMinutes', s.duration_minutes,
        'venueName', s.venue_name,
        'venueAddress', s.venue_address,
        'status', s.status,
        'publishVersion', s.publish_version,
        'publishedAt', s.published_at,
        'createdAt', s.created_at,
        'updatedAt', s.updated_at,
        'isCompleted', s.is_completed,
        'completedAt', s.completed_at,
        'archivedAssignmentCount', (
          SELECT pg_catalog.count(*)::integer
          FROM private.acst_exam_seat_assignment_history h
          WHERE h.session_id = s.id
        ),
        'assignedCount', CASE WHEN s.is_completed IS TRUE THEN (
          SELECT pg_catalog.count(*)::integer
          FROM private.acst_exam_seat_assignment_history h
          WHERE h.session_id = s.id
        ) ELSE (
          SELECT pg_catalog.count(*)::integer
          FROM private.acst_exam_seat_assignments a
          WHERE a.session_id = s.id
        ) END
      ) ORDER BY s.exam_date DESC, s.created_at DESC
    ), '[]'::jsonb
  ) INTO v_sessions
  FROM private.acst_exam_sessions s;

  RETURN pg_catalog.jsonb_build_object('sessions', v_sessions);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_list_acst_exam_sessions(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_acst_exam_sessions(uuid)
  TO service_role;

-- Return one-time congratulations cards, marking them as shown atomically.
CREATE OR REPLACE FUNCTION public.admin_take_acst_session_completion_notices(p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_notices jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  WITH pending AS (
    SELECT s.id
    FROM private.acst_exam_sessions s
    WHERE s.is_completed IS TRUE
      AND s.completion_notice_shown_at IS NULL
    ORDER BY s.completed_at
    FOR UPDATE SKIP LOCKED
  ), marked AS (
    UPDATE private.acst_exam_sessions s
       SET completion_notice_shown_at = pg_catalog.now()
      FROM pending p
     WHERE s.id = p.id
    RETURNING s.id, s.session_name, s.exam_date, s.completed_at,
              s.completion_snapshot
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', id,
        'sessionName', session_name,
        'examDate', exam_date,
        'completedAt', completed_at,
        'assignedStudentsArchived', COALESCE((completion_snapshot->>'assignedStudentsArchived')::integer, 0)
      ) ORDER BY completed_at
    ), '[]'::jsonb
  ) INTO v_notices
  FROM marked;

  RETURN v_notices;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_take_acst_session_completion_notices(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_take_acst_session_completion_notices(uuid)
  TO service_role;

-- A deterministic snapshot builder used both for current-year pages and annual rollover.
CREATE OR REPLACE FUNCTION private.build_acst_year_snapshot(p_acst_year integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_start date;
  v_end date;
  v_result jsonb;
BEGIN
  IF p_acst_year < 2000 OR p_acst_year > 2200 THEN
    RAISE EXCEPTION 'Invalid ACST year.';
  END IF;

  v_start := pg_catalog.make_date(p_acst_year, 4, 1);
  v_end := pg_catalog.make_date(p_acst_year + 1, 4, 1);

  WITH app_data AS (
    SELECT
      a.id,
      a.application_number,
      a.class_code,
      cl.class_name,
      a.course_id,
      c.course_name,
      b.batch_name,
      a.created_at,
      a.test_date,
      a.test_status,
      d.full_name,
      d.email,
      d.phone,
      EXISTS (
        SELECT 1
        FROM public.admission_applications aa
        JOIN public.enrollments e ON e.admission_application_id = aa.id
        JOIN public.students st ON st.user_id = e.student_id
        WHERE aa.acst_application_id = a.id
      ) AS admitted,
      (
        SELECT st.roll_number
        FROM public.admission_applications aa
        JOIN public.enrollments e ON e.admission_application_id = aa.id
        JOIN public.students st ON st.user_id = e.student_id
        WHERE aa.acst_application_id = a.id
        ORDER BY e.enrolled_at DESC, e.created_at DESC
        LIMIT 1
      ) AS roll_number
    FROM private.acst_applications a
    LEFT JOIN private.acst_applicant_details d ON d.application_id = a.id
    LEFT JOIN public.classes cl ON cl.class_code = a.class_code
    LEFT JOIN public.courses c ON c.id = a.course_id
    LEFT JOIN public.batches b ON b.id = a.target_batch_id
    WHERE (a.created_at AT TIME ZONE 'Asia/Kolkata')::date >= v_start
      AND (a.created_at AT TIME ZONE 'Asia/Kolkata')::date < v_end
  ),
  course_rows AS (
    SELECT
      ad.class_code,
      COALESCE(ad.class_name, ad.class_code) AS class_name,
      ad.course_id,
      COALESCE(ad.course_name, 'Course') AS course_name,
      pg_catalog.count(*)::integer AS total_registrations,
      pg_catalog.count(*) FILTER (WHERE ad.admitted)::integer AS admitted_count,
      pg_catalog.count(*) FILTER (WHERE NOT ad.admitted)::integer AS not_admitted_count
    FROM app_data ad
    GROUP BY ad.class_code, ad.class_name, ad.course_id, ad.course_name
  ),
  refund_data AS (
    SELECT
      pe.razorpay_order_id,
      pg_catalog.sum(pe.amount_paise) FILTER (
        WHERE pe.event_type = 'refund.processed'
          AND (COALESCE(pe.event_created_at, pe.received_at) AT TIME ZONE 'Asia/Kolkata')::date >= v_start
          AND (COALESCE(pe.event_created_at, pe.received_at) AT TIME ZONE 'Asia/Kolkata')::date < v_end
      ) AS refunded_paise,
      pg_catalog.count(*) FILTER (
        WHERE pe.event_type = 'payment.failed'
          AND (COALESCE(pe.event_created_at, pe.received_at) AT TIME ZONE 'Asia/Kolkata')::date >= v_start
          AND (COALESCE(pe.event_created_at, pe.received_at) AT TIME ZONE 'Asia/Kolkata')::date < v_end
      ) AS failed_attempts
    FROM private.acst_payment_events pe
    WHERE pe.razorpay_order_id IS NOT NULL
    GROUP BY pe.razorpay_order_id
  ),
  payment_rows AS (
    SELECT
      po.*,
      a.application_number,
      COALESCE(d.full_name, po.full_name) AS applicant_name,
      COALESCE(d.phone, po.phone) AS applicant_phone,
      cl.class_name,
      c.course_name,
      COALESCE(rd.refunded_paise, 0)::bigint AS refunded_paise,
      COALESCE(rd.failed_attempts, 0)::integer AS failed_attempts
    FROM private.acst_payment_orders po
    LEFT JOIN private.acst_applications a ON a.id = po.application_id
    LEFT JOIN private.acst_applicant_details d ON d.application_id = a.id
    LEFT JOIN public.batches b ON b.id = po.target_batch_id
    LEFT JOIN public.courses c ON c.id = COALESCE(a.course_id, b.course_id)
    LEFT JOIN public.classes cl ON cl.class_code = COALESCE(a.class_code, c.class_code)
    LEFT JOIN refund_data rd ON rd.razorpay_order_id = po.razorpay_order_id
    WHERE (COALESCE(po.completed_at, po.created_at) AT TIME ZONE 'Asia/Kolkata')::date >= v_start
      AND (COALESCE(po.completed_at, po.created_at) AT TIME ZONE 'Asia/Kolkata')::date < v_end
      AND (po.status = 'paid' OR NOT private.acst_order_has_paid_sibling(po.id))
  ),
  funds_summary AS (
    SELECT
      pg_catalog.count(*) FILTER (WHERE status = 'paid' AND razorpay_payment_id IS NOT NULL)::integer AS paid_orders,
      COALESCE(pg_catalog.sum(registration_fee_paise + coupon_discount_paise) FILTER (WHERE status = 'paid'), 0)::bigint AS original_fee_paise,
      COALESCE(pg_catalog.sum(coupon_discount_paise) FILTER (WHERE status = 'paid'), 0)::bigint AS coupon_discount_paise,
      COALESCE(pg_catalog.sum(registration_fee_paise) FILTER (WHERE status = 'paid' AND razorpay_payment_id IS NOT NULL), 0)::bigint AS gross_collected_paise,
      COALESCE((SELECT pg_catalog.sum(pe.amount_paise) FROM private.acst_payment_events pe WHERE pe.event_type = 'refund.processed' AND (COALESCE(pe.event_created_at, pe.received_at) AT TIME ZONE 'Asia/Kolkata')::date >= v_start AND (COALESCE(pe.event_created_at, pe.received_at) AT TIME ZONE 'Asia/Kolkata')::date < v_end), 0)::bigint AS refunded_paise,
      pg_catalog.count(*) FILTER (WHERE status = 'created')::integer AS pending_orders,
      pg_catalog.count(*) FILTER (WHERE status = 'expired')::integer AS expired_orders,
      COALESCE(pg_catalog.sum(failed_attempts), 0)::integer AS failed_attempts
    FROM payment_rows
  ),
  pending_refund_summary AS (
    SELECT pg_catalog.count(DISTINCT created_event.razorpay_refund_id)::integer AS pending_refunds
    FROM private.acst_payment_events created_event
    WHERE created_event.event_type = 'refund.created'
      AND created_event.razorpay_refund_id IS NOT NULL
      AND (COALESCE(created_event.event_created_at, created_event.received_at) AT TIME ZONE 'Asia/Kolkata')::date >= v_start
      AND (COALESCE(created_event.event_created_at, created_event.received_at) AT TIME ZONE 'Asia/Kolkata')::date < v_end
      AND NOT EXISTS (
        SELECT 1 FROM private.acst_payment_events processed_event
        WHERE processed_event.event_type = 'refund.processed'
          AND processed_event.razorpay_refund_id = created_event.razorpay_refund_id
      )
  )
  SELECT pg_catalog.jsonb_build_object(
    'period', pg_catalog.jsonb_build_object(
      'acstYear', p_acst_year,
      'startDate', v_start,
      'endDate', (v_end - 1)
    ),
    'analytics', pg_catalog.jsonb_build_object(
      'summary', pg_catalog.jsonb_build_object(
        'total_registrations', (SELECT pg_catalog.count(*)::integer FROM app_data),
        'admitted_count', (SELECT pg_catalog.count(*)::integer FROM app_data WHERE admitted),
        'not_admitted_count', (SELECT pg_catalog.count(*)::integer FROM app_data WHERE NOT admitted)
      ),
      'courses', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'classCode', class_code,
          'className', class_name,
          'courseId', course_id,
          'courseName', course_name,
          'totalRegistrations', total_registrations,
          'admittedCount', admitted_count,
          'notAdmittedCount', not_admitted_count
        ) ORDER BY class_name, course_name) FROM course_rows
      ), '[]'::jsonb),
      'applications', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'applicationId', id,
          'applicationNumber', application_number,
          'fullName', full_name,
          'email', email,
          'phone', phone,
          'classCode', class_code,
          'className', class_name,
          'courseName', course_name,
          'batchName', batch_name,
          'createdAt', created_at,
          'testDate', test_date,
          'testStatus', test_status,
          'admitted', admitted,
          'rollNumber', roll_number
        ) ORDER BY created_at DESC) FROM app_data
      ), '[]'::jsonb)
    ),
    'funds', pg_catalog.jsonb_build_object(
      'summary', (
        SELECT pg_catalog.jsonb_build_object(
          'original_fee_paise', original_fee_paise,
          'coupon_discount_paise', coupon_discount_paise,
          'gross_collected_paise', gross_collected_paise,
          'refunded_paise', refunded_paise,
          'net_collected_paise', gross_collected_paise - refunded_paise,
          'pending_orders', pending_orders,
          'expired_orders', expired_orders,
          'failed_attempts', failed_attempts,
          'pending_refunds', (SELECT pending_refunds FROM pending_refund_summary)
        ) FROM funds_summary
      ),
      'paymentReport', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'orderId', razorpay_order_id,
          'fullName', applicant_name,
          'phone', applicant_phone,
          'className', class_name,
          'courseName', course_name,
          'applicationNumber', application_number,
          'actualPaidPaise', CASE WHEN status = 'paid' AND razorpay_payment_id IS NOT NULL THEN registration_fee_paise ELSE 0 END,
          'status', CASE WHEN status = 'paid' AND razorpay_payment_id IS NOT NULL THEN 'paid' WHEN status = 'expired' THEN 'expired' WHEN failed_attempts > 0 THEN 'failed' ELSE status END,
          'createdAt', created_at
        ) ORDER BY created_at DESC) FROM payment_rows
      ), '[]'::jsonb)
    )
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION private.build_acst_year_snapshot(integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.build_acst_year_snapshot(integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.service_process_acst_annual_rollovers()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_current_acst_year integer;
  v_first_year integer;
  v_last_closed_year integer;
  v_year integer;
  v_snapshot jsonb;
  v_count integer := 0;
BEGIN
  v_current_acst_year := CASE
    WHEN extract(month FROM v_today)::integer >= 4
      THEN extract(year FROM v_today)::integer
    ELSE extract(year FROM v_today)::integer - 1
  END;
  v_last_closed_year := v_current_acst_year - 1;

  SELECT LEAST(
    COALESCE((SELECT pg_catalog.min((created_at AT TIME ZONE 'Asia/Kolkata')::date) FROM private.acst_applications), date '9999-12-31'),
    COALESCE((SELECT pg_catalog.min((created_at AT TIME ZONE 'Asia/Kolkata')::date) FROM private.acst_payment_orders), date '9999-12-31')
  ) INTO v_today;

  IF v_today = date '9999-12-31' THEN
    RETURN 0;
  END IF;

  v_first_year := extract(year FROM v_today)::integer;
  IF extract(month FROM v_today)::integer < 4 THEN
    v_first_year := v_first_year - 1;
  END IF;

  FOR v_year IN
    SELECT generate_series(v_first_year, v_last_closed_year)
  LOOP
    IF EXISTS (SELECT 1 FROM private.acst_annual_history h WHERE h.acst_year = v_year) THEN
      CONTINUE;
    END IF;

    v_snapshot := private.build_acst_year_snapshot(v_year);

    INSERT INTO private.acst_annual_history (
      acst_year, period_start, period_end, analytics_snapshot, funds_snapshot
    ) VALUES (
      v_year,
      pg_catalog.make_date(v_year, 4, 1),
      pg_catalog.make_date(v_year + 1, 3, 31),
      COALESCE(v_snapshot->'analytics', '{}'::jsonb),
      COALESCE(v_snapshot->'funds', '{}'::jsonb)
    ) ON CONFLICT (acst_year) DO NOTHING;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.service_process_acst_annual_rollovers()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_process_acst_annual_rollovers()
  TO service_role;

CREATE OR REPLACE FUNCTION public.admin_get_acst_current_year_data(p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_year integer;
  v_snapshot jsonb;
  v_history jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Active administrator access required.';
  END IF;

  v_year := CASE
    WHEN extract(month FROM v_today)::integer >= 4
      THEN extract(year FROM v_today)::integer
    ELSE extract(year FROM v_today)::integer - 1
  END;
  v_snapshot := private.build_acst_year_snapshot(v_year);

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'acstYear', acst_year,
    'periodStart', period_start,
    'periodEnd', period_end,
    'analytics', analytics_snapshot,
    'funds', funds_snapshot,
    'archivedAt', archived_at
  ) ORDER BY acst_year DESC), '[]'::jsonb)
  INTO v_history
  FROM private.acst_annual_history;

  RETURN v_snapshot || pg_catalog.jsonb_build_object('annualHistory', v_history);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_get_acst_current_year_data(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_acst_current_year_data(uuid)
  TO service_role;

COMMIT;
