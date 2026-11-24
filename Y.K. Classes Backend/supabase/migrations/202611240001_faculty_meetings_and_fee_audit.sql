-- Phase 9: faculty meeting calendar, notification queues and financial audit trail.
BEGIN;

-- When an ACST exam has ended, copy every active seat assignment to immutable
-- history and then clear the active assignment rows for that completed session.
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
    SELECT s.* FROM private.acst_exam_sessions s
    WHERE s.status = 'published' AND s.is_completed IS NOT TRUE
      AND (s.exam_date + s.start_time + pg_catalog.make_interval(mins => s.duration_minutes)) < v_local_now
    ORDER BY s.exam_date, s.start_time FOR UPDATE SKIP LOCKED
  LOOP
    INSERT INTO private.acst_exam_seat_assignment_history(
      original_assignment_id, session_id, application_id, seat_id, assigned_by, assigned_at, seat_snapshot
    )
    SELECT sa.id, sa.session_id, sa.application_id, sa.seat_id, sa.assigned_by, sa.assigned_at,
      pg_catalog.jsonb_build_object(
        'seatNumber', st.seat_number, 'benchSide', st.bench_side,
        'columnNumber', col.column_number, 'benchNumber', bn.bench_number,
        'floorNumber', loc.floor_number, 'floorName', fl.floor_name,
        'spaceType', loc.space_type, 'locationName', loc.display_name
      )
    FROM private.acst_exam_seat_assignments sa
    LEFT JOIN private.acst_exam_seats st ON st.id = sa.seat_id
    LEFT JOIN private.acst_exam_columns col ON col.id = st.column_id
    LEFT JOIN private.acst_exam_benches bn ON bn.id = st.bench_id
    LEFT JOIN private.acst_exam_locations loc ON loc.id = st.location_id
    LEFT JOIN private.acst_exam_floors fl ON fl.floor_number = loc.floor_number
    WHERE sa.session_id = v_session.id
    ON CONFLICT (original_assignment_id) DO NOTHING;

    SELECT pg_catalog.count(*)::integer INTO v_archived_count
    FROM private.acst_exam_seat_assignment_history h WHERE h.session_id = v_session.id;

    -- The history snapshot above is the durable record; remove the active sitting assignments.
    DELETE FROM private.acst_exam_seat_assignments WHERE session_id = v_session.id;

    UPDATE private.acst_exam_sessions
    SET is_completed = true, completed_at = pg_catalog.now(),
        completion_snapshot = pg_catalog.jsonb_build_object(
          'sessionId', v_session.id, 'sessionName', v_session.session_name,
          'examDate', v_session.exam_date, 'reportingTime', v_session.reporting_time,
          'startTime', v_session.start_time, 'durationMinutes', v_session.duration_minutes,
          'venueName', v_session.venue_name, 'venueAddress', v_session.venue_address,
          'assignedStudentsArchived', v_archived_count, 'activeAssignmentsCleared', true,
          'archivedAt', pg_catalog.now()
        ),
        updated_at = pg_catalog.now()
    WHERE id = v_session.id;
    v_completed_count := v_completed_count + 1;
  END LOOP;
  RETURN v_completed_count;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_process_acst_session_completions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_process_acst_session_completions() TO service_role;

CREATE TABLE IF NOT EXISTS public.faculty_meetings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_date date NOT NULL,
  starts_at time NOT NULL,
  ends_at time NOT NULL,
  agenda text NOT NULL CHECK (char_length(btrim(agenda)) BETWEEN 10 AND 2000),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled', 'completed')),
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS faculty_meetings_date_status_idx ON public.faculty_meetings(status, meeting_date, starts_at);
ALTER TABLE public.faculty_meetings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.faculty_meetings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.faculty_meetings TO service_role;

CREATE TABLE IF NOT EXISTS public.faculty_meeting_attendees (
  meeting_id uuid NOT NULL REFERENCES public.faculty_meetings(id) ON DELETE RESTRICT,
  teacher_id uuid NOT NULL REFERENCES public.teachers(user_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (meeting_id, teacher_id)
);
CREATE INDEX IF NOT EXISTS faculty_meeting_attendees_teacher_idx ON public.faculty_meeting_attendees(teacher_id, meeting_id);
ALTER TABLE public.faculty_meeting_attendees ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.faculty_meeting_attendees FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.faculty_meeting_attendees TO service_role;

CREATE TABLE IF NOT EXISTS public.faculty_meeting_notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id uuid NOT NULL REFERENCES public.faculty_meetings(id) ON DELETE RESTRICT,
  teacher_id uuid NOT NULL REFERENCES public.teachers(user_id) ON DELETE RESTRICT,
  channel text NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  recipients text[] NOT NULL DEFAULT '{}',
  message text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'awaiting_provider', 'cancelled')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS faculty_meeting_notification_outbox_pending_idx
  ON public.faculty_meeting_notification_outbox(channel, status, created_at);
ALTER TABLE public.faculty_meeting_notification_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.faculty_meeting_notification_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.faculty_meeting_notification_outbox TO service_role;

CREATE OR REPLACE FUNCTION public.admin_create_faculty_meeting(
  p_actor_id uuid,
  p_meeting_date date,
  p_starts_at time,
  p_ends_at time,
  p_agenda text,
  p_teacher_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_meeting_id uuid;
  v_teacher_id uuid;
  v_teacher record;
  v_message text;
  v_count integer;
  v_now timestamp without time zone := now() AT TIME ZONE 'Asia/Kolkata';
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  IF p_meeting_date IS NULL OR p_starts_at IS NULL OR p_ends_at IS NULL OR p_ends_at <= p_starts_at
     OR char_length(btrim(coalesce(p_agenda, ''))) NOT BETWEEN 10 AND 2000 THEN
    RAISE EXCEPTION 'Enter a valid meeting date, start/end time and agenda (10–2,000 characters).';
  END IF;
  IF (p_meeting_date + p_ends_at) <= v_now THEN RAISE EXCEPTION 'Meeting end time must be in the future.'; END IF;
  IF coalesce(array_length(p_teacher_ids, 1), 0) = 0 THEN RAISE EXCEPTION 'Select at least one active faculty member.'; END IF;
  IF (SELECT count(DISTINCT x) FROM unnest(p_teacher_ids) AS ids(x)) <> array_length(p_teacher_ids, 1) THEN
    RAISE EXCEPTION 'A faculty member can only be selected once.';
  END IF;

  PERFORM 1 FROM public.teachers t
  WHERE t.user_id = ANY(p_teacher_ids) AND t.is_active IS TRUE
  ORDER BY t.user_id FOR UPDATE;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> array_length(p_teacher_ids, 1) THEN RAISE EXCEPTION 'One or more selected faculty accounts are inactive or unavailable.'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.faculty_meetings m
    JOIN public.faculty_meeting_attendees a ON a.meeting_id = m.id
    WHERE a.teacher_id = ANY(p_teacher_ids) AND m.status = 'scheduled' AND m.meeting_date = p_meeting_date
      AND m.starts_at < p_ends_at AND m.ends_at > p_starts_at
  ) THEN RAISE EXCEPTION 'One or more selected faculty members already have an overlapping meeting.'; END IF;

  INSERT INTO public.faculty_meetings(meeting_date, starts_at, ends_at, agenda, created_by)
  VALUES (p_meeting_date, p_starts_at, p_ends_at, btrim(p_agenda), p_actor_id)
  RETURNING id INTO v_meeting_id;

  FOREACH v_teacher_id IN ARRAY p_teacher_ids LOOP
    INSERT INTO public.faculty_meeting_attendees(meeting_id, teacher_id) VALUES (v_meeting_id, v_teacher_id);
    SELECT p.full_name, d.contact_email, d.mobile INTO v_teacher
    FROM public.profiles p LEFT JOIN private.teacher_private_details d ON d.teacher_id = p.id
    WHERE p.id = v_teacher_id;
    v_message := 'Faculty meeting scheduled for ' || to_char(p_meeting_date, 'DD Mon YYYY') || ' from ' ||
      to_char(p_starts_at, 'HH12:MI AM') || ' to ' || to_char(p_ends_at, 'HH12:MI AM') || '. Agenda: ' || btrim(p_agenda);
    INSERT INTO public.teacher_notifications(teacher_id, notification_type, title, body, metadata)
    VALUES (v_teacher_id, 'faculty_meeting', 'Faculty meeting scheduled', v_message,
      jsonb_build_object('meetingId', v_meeting_id, 'meetingDate', p_meeting_date, 'startsAt', p_starts_at, 'endsAt', p_ends_at, 'agenda', btrim(p_agenda)));
    IF v_teacher.contact_email IS NOT NULL AND btrim(v_teacher.contact_email) <> '' THEN
      INSERT INTO public.faculty_meeting_notification_outbox(meeting_id, teacher_id, channel, recipients, message, status)
      VALUES (v_meeting_id, v_teacher_id, 'email', ARRAY[lower(btrim(v_teacher.contact_email))], v_message, 'pending');
    END IF;
    IF v_teacher.mobile IS NOT NULL AND btrim(v_teacher.mobile) <> '' THEN
      INSERT INTO public.faculty_meeting_notification_outbox(meeting_id, teacher_id, channel, recipients, message, status)
      VALUES (v_meeting_id, v_teacher_id, 'sms', ARRAY[regexp_replace(v_teacher.mobile, '[^0-9+]', '', 'g')], v_message, 'awaiting_provider');
      INSERT INTO public.faculty_meeting_notification_outbox(meeting_id, teacher_id, channel, recipients, message, status)
      VALUES (v_meeting_id, v_teacher_id, 'whatsapp', ARRAY[regexp_replace(v_teacher.mobile, '[^0-9+]', '', 'g')], v_message, 'awaiting_provider');
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'meetingId', v_meeting_id, 'facultyCount', v_count,
    'message', 'Meeting saved. In-app and email notifications have been queued for selected faculty.');
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_create_faculty_meeting(uuid, date, time, time, text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_create_faculty_meeting(uuid, date, time, time, text, uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_set_faculty_meeting_status(p_actor_id uuid, p_meeting_id uuid, p_status text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_meeting public.faculty_meetings%ROWTYPE;
  v_attendee record;
  v_message text;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  IF p_status NOT IN ('scheduled', 'cancelled') THEN RAISE EXCEPTION 'Meeting status must be scheduled or cancelled.'; END IF;
  UPDATE public.faculty_meetings SET status = p_status, updated_at = now() WHERE id = p_meeting_id RETURNING * INTO v_meeting;
  IF NOT FOUND THEN RAISE EXCEPTION 'Meeting not found.'; END IF;
  IF p_status = 'cancelled' THEN
    UPDATE public.faculty_meeting_notification_outbox SET status = 'cancelled', updated_at = now()
    WHERE meeting_id = p_meeting_id AND status IN ('pending', 'failed', 'awaiting_provider');
    FOR v_attendee IN
      SELECT a.teacher_id, p.full_name, d.contact_email, d.mobile
      FROM public.faculty_meeting_attendees a JOIN public.profiles p ON p.id = a.teacher_id
      LEFT JOIN private.teacher_private_details d ON d.teacher_id = a.teacher_id
      WHERE a.meeting_id = p_meeting_id
    LOOP
      v_message := 'Faculty meeting scheduled for ' || to_char(v_meeting.meeting_date, 'DD Mon YYYY') || ' from ' ||
        to_char(v_meeting.starts_at, 'HH12:MI AM') || ' to ' || to_char(v_meeting.ends_at, 'HH12:MI AM') || ' has been cancelled. Agenda: ' || v_meeting.agenda;
      INSERT INTO public.teacher_notifications(teacher_id, notification_type, title, body, metadata)
      VALUES (v_attendee.teacher_id, 'faculty_meeting_cancelled', 'Faculty meeting cancelled', v_message, jsonb_build_object('meetingId', p_meeting_id));
      IF v_attendee.contact_email IS NOT NULL AND btrim(v_attendee.contact_email) <> '' THEN
        INSERT INTO public.faculty_meeting_notification_outbox(meeting_id, teacher_id, channel, recipients, message, status)
        VALUES (p_meeting_id, v_attendee.teacher_id, 'email', ARRAY[lower(btrim(v_attendee.contact_email))], v_message, 'pending');
      END IF;
      IF v_attendee.mobile IS NOT NULL AND btrim(v_attendee.mobile) <> '' THEN
        INSERT INTO public.faculty_meeting_notification_outbox(meeting_id, teacher_id, channel, recipients, message, status)
        VALUES (p_meeting_id, v_attendee.teacher_id, 'sms', ARRAY[regexp_replace(v_attendee.mobile, '[^0-9+]', '', 'g')], v_message, 'awaiting_provider');
        INSERT INTO public.faculty_meeting_notification_outbox(meeting_id, teacher_id, channel, recipients, message, status)
        VALUES (p_meeting_id, v_attendee.teacher_id, 'whatsapp', ARRAY[regexp_replace(v_attendee.mobile, '[^0-9+]', '', 'g')], v_message, 'awaiting_provider');
      END IF;
    END LOOP;
  END IF;
  RETURN jsonb_build_object('success', true, 'status', p_status);
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_set_faculty_meeting_status(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_faculty_meeting_status(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.service_complete_expired_faculty_meetings()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_count integer;
BEGIN
  UPDATE public.faculty_meetings
  SET status = 'completed', updated_at = now()
  WHERE status = 'scheduled' AND (meeting_date + ends_at) < (now() AT TIME ZONE 'Asia/Kolkata');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_complete_expired_faculty_meetings() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_complete_expired_faculty_meetings() TO service_role;

CREATE OR REPLACE FUNCTION public.service_claim_faculty_meeting_emails(p_limit integer DEFAULT 10)
RETURNS TABLE(outbox_id uuid, recipients text[], message text, teacher_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT o.id FROM public.faculty_meeting_notification_outbox o
    WHERE o.channel = 'email' AND o.status IN ('pending', 'failed') AND o.attempts < 5
    ORDER BY o.created_at FOR UPDATE SKIP LOCKED
    LIMIT greatest(1, least(coalesce(p_limit, 10), 25))
  ), claimed AS (
    UPDATE public.faculty_meeting_notification_outbox o
    SET status = 'processing', attempts = attempts + 1, updated_at = now()
    FROM candidates c WHERE o.id = c.id
    RETURNING o.id, o.recipients, o.message, o.teacher_id
  )
  SELECT c.id, c.recipients, c.message, p.full_name
  FROM claimed c JOIN public.profiles p ON p.id = c.teacher_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_claim_faculty_meeting_emails(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_claim_faculty_meeting_emails(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.service_complete_faculty_meeting_email(p_outbox_id uuid, p_success boolean, p_error text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.faculty_meeting_notification_outbox
  SET status = CASE WHEN p_success THEN 'sent' ELSE 'failed' END,
      last_error = CASE WHEN p_success THEN NULL ELSE left(coalesce(p_error, 'Email delivery failed.'), 1000) END,
      sent_at = CASE WHEN p_success THEN now() ELSE sent_at END,
      updated_at = now()
  WHERE id = p_outbox_id AND status = 'processing';
  RETURN FOUND;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_complete_faculty_meeting_email(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_complete_faculty_meeting_email(uuid, boolean, text) TO service_role;

-- Append-only audit trail for financial state changes. No raw student contact data is stored.
CREATE TABLE IF NOT EXISTS public.fee_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  entity_type text NOT NULL CHECK (entity_type IN ('payment', 'fee_installment', 'enrollment')),
  entity_id uuid NOT NULL,
  student_id uuid REFERENCES public.students(user_id) ON DELETE SET NULL,
  enrollment_id uuid REFERENCES public.enrollments(id) ON DELETE SET NULL,
  payment_id uuid REFERENCES public.payments(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  before_state jsonb,
  after_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fee_audit_events_created_idx ON public.fee_audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS fee_audit_events_student_created_idx ON public.fee_audit_events(student_id, created_at DESC);
ALTER TABLE public.fee_audit_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fee_audit_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.fee_audit_events TO service_role;

CREATE OR REPLACE FUNCTION public.audit_payment_financial_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_student_id uuid; v_enrollment_id uuid; v_event_type text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.amount_paise IS NOT DISTINCT FROM OLD.amount_paise
     AND NEW.gateway_payment_id IS NOT DISTINCT FROM OLD.gateway_payment_id THEN RETURN NEW; END IF;
  v_enrollment_id := NEW.enrollment_id;
  IF v_enrollment_id IS NULL AND NEW.fee_installment_id IS NOT NULL THEN
    SELECT fi.enrollment_id INTO v_enrollment_id FROM public.fee_installments fi WHERE fi.id = NEW.fee_installment_id;
  END IF;
  IF v_enrollment_id IS NOT NULL THEN SELECT e.student_id INTO v_student_id FROM public.enrollments e WHERE e.id = v_enrollment_id; END IF;
  IF v_student_id IS NULL AND NEW.admission_application_id IS NOT NULL THEN
    SELECT aa.enrolled_student_id INTO v_student_id FROM public.admission_applications aa WHERE aa.id = NEW.admission_application_id;
  END IF;
  v_event_type := CASE WHEN TG_OP = 'INSERT' THEN CASE WHEN NEW.status::text = 'captured' THEN 'payment_captured' ELSE 'payment_created' END ELSE 'payment_status_changed' END;
  INSERT INTO public.fee_audit_events(event_type, entity_type, entity_id, student_id, enrollment_id, payment_id, actor_user_id, before_state, after_state)
  VALUES (v_event_type, 'payment', NEW.id, v_student_id, v_enrollment_id, NEW.id, coalesce(NEW.collected_by, auth.uid()),
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - 'gateway_payment_id' ELSE NULL END,
    to_jsonb(NEW) - 'gateway_payment_id');
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_audit_payment_financial_change ON public.payments;
CREATE TRIGGER trg_audit_payment_financial_change
AFTER INSERT OR UPDATE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.audit_payment_financial_change();

CREATE OR REPLACE FUNCTION public.audit_fee_installment_financial_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_student_id uuid; v_event_type text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.amount_paise IS NOT DISTINCT FROM OLD.amount_paise
     AND NEW.amount_paid_paise IS NOT DISTINCT FROM OLD.amount_paid_paise
     AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.due_date IS NOT DISTINCT FROM OLD.due_date THEN RETURN NEW; END IF;
  SELECT e.student_id INTO v_student_id FROM public.enrollments e WHERE e.id = NEW.enrollment_id;
  v_event_type := CASE WHEN TG_OP = 'INSERT' THEN 'fee_installment_created' ELSE 'fee_installment_updated' END;
  INSERT INTO public.fee_audit_events(event_type, entity_type, entity_id, student_id, enrollment_id, actor_user_id, before_state, after_state)
  VALUES (v_event_type, 'fee_installment', NEW.id, v_student_id, NEW.enrollment_id, auth.uid(),
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END, to_jsonb(NEW));
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_audit_fee_installment_financial_change ON public.fee_installments;
CREATE TRIGGER trg_audit_fee_installment_financial_change
AFTER INSERT OR UPDATE ON public.fee_installments
FOR EACH ROW EXECUTE FUNCTION public.audit_fee_installment_financial_change();

CREATE OR REPLACE FUNCTION public.audit_enrollment_lifecycle_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  INSERT INTO public.fee_audit_events(event_type, entity_type, entity_id, student_id, enrollment_id, actor_user_id, before_state, after_state)
  VALUES ('enrollment_status_changed', 'enrollment', NEW.id, NEW.student_id, NEW.id, auth.uid(),
    jsonb_build_object('status', OLD.status, 'updated_at', OLD.updated_at),
    jsonb_build_object('status', NEW.status, 'updated_at', NEW.updated_at));
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_audit_enrollment_lifecycle_change ON public.enrollments;
CREATE TRIGGER trg_audit_enrollment_lifecycle_change
AFTER UPDATE ON public.enrollments
FOR EACH ROW EXECUTE FUNCTION public.audit_enrollment_lifecycle_change();

COMMIT;
