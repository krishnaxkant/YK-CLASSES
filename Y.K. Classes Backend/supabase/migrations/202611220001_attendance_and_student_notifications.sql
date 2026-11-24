-- Phase 7: teacher attendance marking, student attendance summaries and absence notifications.
BEGIN;

ALTER TABLE public.attendance_sessions
  ADD COLUMN IF NOT EXISTS timetable_entry_id uuid REFERENCES public.timetable_entries(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS attendance_sessions_timetable_date_uidx
  ON public.attendance_sessions(timetable_entry_id, class_date)
  WHERE timetable_entry_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.student_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  notification_type text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS student_notifications_student_created_idx
  ON public.student_notifications(student_id, created_at DESC);
ALTER TABLE public.student_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.student_notifications FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.student_notifications TO service_role;

CREATE TABLE IF NOT EXISTS public.attendance_notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_record_id uuid NOT NULL REFERENCES public.attendance_records(id) ON DELETE RESTRICT,
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  channel text NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  recipients text[] NOT NULL DEFAULT '{}',
  message text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'awaiting_provider')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS attendance_notification_outbox_pending_idx
  ON public.attendance_notification_outbox(channel, status, created_at);
ALTER TABLE public.attendance_notification_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_notification_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.attendance_notification_outbox TO service_role;

CREATE TABLE IF NOT EXISTS public.teacher_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id uuid NOT NULL REFERENCES public.teachers(user_id) ON DELETE RESTRICT,
  notification_type text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS teacher_notifications_teacher_created_idx ON public.teacher_notifications(teacher_id, created_at DESC);
ALTER TABLE public.teacher_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.teacher_notifications FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.teacher_notifications TO service_role;

CREATE TABLE IF NOT EXISTS public.class_assignment_notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  timetable_entry_id uuid NOT NULL REFERENCES public.timetable_entries(id) ON DELETE RESTRICT,
  recipient_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  recipient_role text NOT NULL CHECK (recipient_role IN ('student', 'teacher')),
  channel text NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  recipients text[] NOT NULL DEFAULT '{}',
  message text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'awaiting_provider')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS class_assignment_notification_outbox_pending_idx
  ON public.class_assignment_notification_outbox(channel, status, created_at);
ALTER TABLE public.class_assignment_notification_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.class_assignment_notification_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.class_assignment_notification_outbox TO service_role;

CREATE OR REPLACE FUNCTION public.notify_timetable_entry_created()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_course_name text;
  v_batch_name text;
  v_class_name text;
  v_teacher record;
  v_student record;
  v_message text;
  v_emails text[];
  v_phones text[];
  v_day text;
BEGIN
  IF NEW.is_active IS NOT TRUE OR NEW.teacher_id IS NULL THEN RETURN NEW; END IF;
  SELECT c.course_name, cl.class_name, b.batch_name INTO v_course_name, v_class_name, v_batch_name
  FROM public.courses c JOIN public.classes cl ON cl.class_code = c.class_code
  JOIN public.batches b ON b.course_id = c.id
  WHERE c.id = NEW.course_id AND b.id = NEW.batch_id;
  v_day := CASE NEW.day_of_week WHEN 0 THEN 'Sunday' WHEN 1 THEN 'Monday' WHEN 2 THEN 'Tuesday' WHEN 3 THEN 'Wednesday' WHEN 4 THEN 'Thursday' WHEN 5 THEN 'Friday' ELSE 'Saturday' END;
  v_message := 'New class scheduled: ' || NEW.subject || ' for ' || coalesce(v_class_name, NEW.class_code) || ' · ' || coalesce(v_course_name, 'Course') ||
    ' (' || coalesce(v_batch_name, 'Batch') || ') on ' || v_day || ' from ' || to_char(NEW.starts_at, 'HH12:MI AM') || ' to ' || to_char(NEW.ends_at, 'HH12:MI AM') ||
    CASE WHEN NEW.room_label IS NOT NULL THEN ' in ' || NEW.room_label ELSE '' END ||
    CASE WHEN NEW.valid_from IS NOT NULL THEN '. Schedule starts ' || to_char(NEW.valid_from, 'DD Mon YYYY') ELSE '' END ||
    CASE WHEN NEW.valid_until IS NOT NULL THEN ' and ends ' || to_char(NEW.valid_until, 'DD Mon YYYY') ELSE '' END || '.';

  SELECT p.full_name, d.contact_email, d.mobile INTO v_teacher
  FROM public.profiles p LEFT JOIN private.teacher_private_details d ON d.teacher_id = p.id
  WHERE p.id = NEW.teacher_id;
  IF FOUND THEN
    INSERT INTO public.teacher_notifications(teacher_id, notification_type, title, body, metadata)
    VALUES (NEW.teacher_id, 'class_assigned', 'New class assigned', v_message,
      jsonb_build_object('timetableEntryId', NEW.id, 'subject', NEW.subject, 'dayOfWeek', NEW.day_of_week, 'startsAt', NEW.starts_at, 'endsAt', NEW.ends_at));
    IF v_teacher.contact_email IS NOT NULL AND btrim(v_teacher.contact_email) <> '' THEN
      INSERT INTO public.class_assignment_notification_outbox(timetable_entry_id, recipient_user_id, recipient_role, channel, recipients, message, status)
      VALUES (NEW.id, NEW.teacher_id, 'teacher', 'email', ARRAY[lower(btrim(v_teacher.contact_email))], v_message, 'pending');
    END IF;
    IF v_teacher.mobile IS NOT NULL AND btrim(v_teacher.mobile) <> '' THEN
      INSERT INTO public.class_assignment_notification_outbox(timetable_entry_id, recipient_user_id, recipient_role, channel, recipients, message, status)
      VALUES (NEW.id, NEW.teacher_id, 'teacher', 'sms', ARRAY[regexp_replace(v_teacher.mobile, '\s+', '', 'g')], v_message, 'awaiting_provider');
      INSERT INTO public.class_assignment_notification_outbox(timetable_entry_id, recipient_user_id, recipient_role, channel, recipients, message, status)
      VALUES (NEW.id, NEW.teacher_id, 'teacher', 'whatsapp', ARRAY[regexp_replace(v_teacher.mobile, '\s+', '', 'g')], v_message, 'awaiting_provider');
    END IF;
  END IF;

  FOR v_student IN
    SELECT e.student_id, p.full_name, d.student_email, d.guardian_email, d.student_phone, d.guardian_phone
    FROM public.enrollments e JOIN public.profiles p ON p.id = e.student_id
    LEFT JOIN private.student_private_details d ON d.student_id = e.student_id
    WHERE e.batch_id = NEW.batch_id AND e.status = 'active'
  LOOP
    INSERT INTO public.student_notifications(student_id, notification_type, title, body, metadata)
    VALUES (v_student.student_id, 'class_schedule_updated', 'New class scheduled', v_message,
      jsonb_build_object('timetableEntryId', NEW.id, 'subject', NEW.subject, 'dayOfWeek', NEW.day_of_week, 'startsAt', NEW.starts_at, 'endsAt', NEW.ends_at));
    SELECT coalesce(array_agg(DISTINCT lower(btrim(email))), '{}') INTO v_emails
    FROM unnest(ARRAY[v_student.student_email, v_student.guardian_email]) AS recipients(email)
    WHERE email IS NOT NULL AND btrim(email) <> '';
    SELECT coalesce(array_agg(DISTINCT regexp_replace(phone, '[^0-9+]', '', 'g')), '{}') INTO v_phones
    FROM unnest(ARRAY[v_student.student_phone, v_student.guardian_phone]) AS contacts(phone)
    WHERE phone IS NOT NULL AND btrim(phone) <> '';
    IF coalesce(array_length(v_emails, 1), 0) > 0 THEN
      INSERT INTO public.class_assignment_notification_outbox(timetable_entry_id, recipient_user_id, recipient_role, channel, recipients, message, status)
      VALUES (NEW.id, v_student.student_id, 'student', 'email', v_emails, v_message, 'pending');
    END IF;
    IF coalesce(array_length(v_phones, 1), 0) > 0 THEN
      INSERT INTO public.class_assignment_notification_outbox(timetable_entry_id, recipient_user_id, recipient_role, channel, recipients, message, status)
      VALUES (NEW.id, v_student.student_id, 'student', 'sms', v_phones, v_message, 'awaiting_provider');
      INSERT INTO public.class_assignment_notification_outbox(timetable_entry_id, recipient_user_id, recipient_role, channel, recipients, message, status)
      VALUES (NEW.id, v_student.student_id, 'student', 'whatsapp', v_phones, v_message, 'awaiting_provider');
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS trg_notify_timetable_entry_created ON public.timetable_entries;
CREATE TRIGGER trg_notify_timetable_entry_created
AFTER INSERT ON public.timetable_entries
FOR EACH ROW EXECUTE FUNCTION public.notify_timetable_entry_created();

CREATE OR REPLACE FUNCTION public.service_claim_class_assignment_emails(p_limit integer DEFAULT 10)
RETURNS TABLE(outbox_id uuid, recipients text[], message text, recipient_name text, recipient_role text, subject text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT o.id FROM public.class_assignment_notification_outbox o
    WHERE o.channel = 'email' AND o.status IN ('pending', 'failed') AND o.attempts < 5
    ORDER BY o.created_at FOR UPDATE SKIP LOCKED
    LIMIT greatest(1, least(coalesce(p_limit, 10), 25))
  ), claimed AS (
    UPDATE public.class_assignment_notification_outbox o
    SET status = 'processing', attempts = attempts + 1, updated_at = now()
    FROM candidates c WHERE o.id = c.id
    RETURNING o.id, o.recipients, o.message, o.recipient_user_id, o.recipient_role, o.timetable_entry_id
  )
  SELECT c.id, c.recipients, c.message, p.full_name, c.recipient_role, te.subject
  FROM claimed c JOIN public.profiles p ON p.id = c.recipient_user_id
  JOIN public.timetable_entries te ON te.id = c.timetable_entry_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_claim_class_assignment_emails(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_claim_class_assignment_emails(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.service_complete_class_assignment_email(p_outbox_id uuid, p_success boolean, p_error text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.class_assignment_notification_outbox
  SET status = CASE WHEN p_success THEN 'sent' ELSE 'failed' END,
      last_error = CASE WHEN p_success THEN NULL ELSE left(coalesce(p_error, 'Email delivery failed.'), 1000) END,
      sent_at = CASE WHEN p_success THEN now() ELSE sent_at END,
      updated_at = now()
  WHERE id = p_outbox_id AND status = 'processing';
  RETURN FOUND;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_complete_class_assignment_email(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_complete_class_assignment_email(uuid, boolean, text) TO service_role;

CREATE OR REPLACE FUNCTION public.teacher_save_attendance(
  p_teacher_id uuid,
  p_timetable_entry_id uuid,
  p_class_date date,
  p_topic text DEFAULT NULL,
  p_records jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_entry public.timetable_entries%ROWTYPE;
  v_session_id uuid;
  v_record jsonb;
  v_student_id uuid;
  v_status public.attendance_status;
  v_previous_status public.attendance_status;
  v_student_count integer;
  v_record_count integer;
  v_distinct_count integer;
  v_absent_count integer := 0;
  v_present_count integer := 0;
  v_student record;
  v_message text;
  v_emails text[];
  v_phones text[];
  v_attendance_record_id uuid;
BEGIN
  IF p_teacher_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.teachers t JOIN public.profiles p ON p.id = t.user_id
    WHERE t.user_id = p_teacher_id AND t.is_active IS TRUE AND p.role = 'teacher' AND p.is_active IS TRUE
  ) THEN RAISE EXCEPTION 'Active faculty access is required.'; END IF;
  IF p_class_date IS NULL OR jsonb_typeof(p_records) <> 'array' THEN RAISE EXCEPTION 'Attendance date and student list are required.'; END IF;
  IF p_class_date > (now() AT TIME ZONE 'Asia/Kolkata')::date THEN RAISE EXCEPTION 'Attendance cannot be marked for a future date.'; END IF;

  SELECT * INTO v_entry FROM public.timetable_entries
  WHERE id = p_timetable_entry_id AND teacher_id = p_teacher_id AND is_active IS TRUE FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'This class assignment is not active or does not belong to this teacher.'; END IF;
  IF extract(dow FROM p_class_date)::smallint <> v_entry.day_of_week THEN RAISE EXCEPTION 'The selected date does not match this class weekday.'; END IF;
  IF v_entry.valid_from IS NOT NULL AND p_class_date < v_entry.valid_from THEN RAISE EXCEPTION 'This class assignment is not valid yet.'; END IF;
  IF v_entry.valid_until IS NOT NULL AND p_class_date > v_entry.valid_until THEN RAISE EXCEPTION 'This class assignment has expired.'; END IF;

  SELECT count(*)::integer INTO v_student_count FROM public.enrollments e
  WHERE e.batch_id = v_entry.batch_id AND e.status = 'active';
  SELECT count(*)::integer, count(DISTINCT value->>'studentId')::integer
    INTO v_record_count, v_distinct_count FROM jsonb_array_elements(p_records);
  IF v_record_count < 1 OR v_record_count <> v_distinct_count OR v_record_count <> v_student_count THEN
    RAISE EXCEPTION 'Attendance must be marked once for every active student in this batch.';
  END IF;

  INSERT INTO public.attendance_sessions(batch_id, subject, class_date, starts_at, ends_at, topic, marked_by, timetable_entry_id)
  VALUES (v_entry.batch_id, v_entry.subject, p_class_date, v_entry.starts_at, v_entry.ends_at, nullif(btrim(coalesce(p_topic, '')), ''), p_teacher_id, v_entry.id)
  ON CONFLICT (timetable_entry_id, class_date) WHERE timetable_entry_id IS NOT NULL
  DO UPDATE SET topic = EXCLUDED.topic, marked_by = EXCLUDED.marked_by
  RETURNING id INTO v_session_id;

  FOR v_record IN SELECT value FROM jsonb_array_elements(p_records) LOOP
    BEGIN v_student_id := (v_record->>'studentId')::uuid;
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Invalid student selected for attendance.'; END;
    BEGIN v_status := (v_record->>'status')::public.attendance_status;
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Attendance status must be Present or Absent.'; END;
    IF v_status NOT IN ('present', 'absent') THEN RAISE EXCEPTION 'Only Present and Absent can be submitted from the Staff Portal.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.enrollments e WHERE e.student_id = v_student_id AND e.batch_id = v_entry.batch_id AND e.status = 'active') THEN
      RAISE EXCEPTION 'A selected student is not enrolled in this class batch.';
    END IF;
    SELECT ar.status INTO v_previous_status FROM public.attendance_records ar
    WHERE ar.session_id = v_session_id AND ar.student_id = v_student_id FOR UPDATE;
    INSERT INTO public.attendance_records(session_id, student_id, status, marked_by, marked_at)
    VALUES (v_session_id, v_student_id, v_status, p_teacher_id, now())
    ON CONFLICT (session_id, student_id)
    DO UPDATE SET status = EXCLUDED.status, marked_by = EXCLUDED.marked_by, marked_at = now();
    IF v_status = 'present' THEN v_present_count := v_present_count + 1; ELSE v_absent_count := v_absent_count + 1; END IF;

    IF v_status = 'absent' AND v_previous_status IS DISTINCT FROM 'absent'::public.attendance_status THEN
      SELECT p.full_name, s.roll_number, d.student_email, d.guardian_email, d.guardian_name, d.student_phone, d.guardian_phone
        INTO v_student
      FROM public.profiles p JOIN public.students s ON s.user_id = p.id
      LEFT JOIN private.student_private_details d ON d.student_id = p.id
      WHERE p.id = v_student_id;
      v_message := coalesce(v_student.full_name, 'Student') || ' (' || coalesce(v_student.roll_number, '') || '): your absence was recorded for ' || v_entry.subject ||
        ' on ' || to_char(p_class_date, 'DD Mon YYYY') || ' from ' || to_char(v_entry.starts_at, 'HH12:MI AM') || ' to ' || to_char(v_entry.ends_at, 'HH12:MI AM') ||
        '. Please catch up on the missed work and contact your teacher if you need help.';
      INSERT INTO public.student_notifications(student_id, notification_type, title, body, metadata)
      VALUES (v_student_id, 'attendance_absent', 'Class absence recorded', v_message,
        jsonb_build_object('sessionId', v_session_id, 'timetableEntryId', v_entry.id, 'subject', v_entry.subject, 'classDate', p_class_date, 'startsAt', v_entry.starts_at, 'endsAt', v_entry.ends_at));
      SELECT coalesce(array_agg(DISTINCT lower(btrim(email))), '{}') INTO v_emails
      FROM unnest(ARRAY[v_student.student_email, v_student.guardian_email]) AS recipients(email)
      WHERE email IS NOT NULL AND btrim(email) <> '';
      SELECT coalesce(array_agg(DISTINCT regexp_replace(phone, '[^0-9+]', '', 'g')), '{}') INTO v_phones
      FROM unnest(ARRAY[v_student.student_phone, v_student.guardian_phone]) AS contacts(phone)
      WHERE phone IS NOT NULL AND btrim(phone) <> '';
      IF coalesce(array_length(v_emails, 1), 0) > 0 THEN
        INSERT INTO public.attendance_notification_outbox(attendance_record_id, student_id, channel, recipients, message, status)
        VALUES ((SELECT id FROM public.attendance_records WHERE session_id = v_session_id AND student_id = v_student_id), v_student_id, 'email', v_emails, v_message, 'pending');
      END IF;
      IF coalesce(array_length(v_phones, 1), 0) > 0 THEN
        v_attendance_record_id := (SELECT id FROM public.attendance_records WHERE session_id = v_session_id AND student_id = v_student_id);
        INSERT INTO public.attendance_notification_outbox(attendance_record_id, student_id, channel, recipients, message, status)
        VALUES (v_attendance_record_id, v_student_id, 'sms', v_phones, v_message, 'awaiting_provider');
        INSERT INTO public.attendance_notification_outbox(attendance_record_id, student_id, channel, recipients, message, status)
        VALUES (v_attendance_record_id, v_student_id, 'whatsapp', v_phones, v_message, 'awaiting_provider');
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'sessionId', v_session_id, 'presentCount', v_present_count, 'absentCount', v_absent_count,
    'message', 'Attendance saved. In-app absence notices were created and email notifications were queued where addresses are available.');
END;
$function$;
REVOKE ALL ON FUNCTION public.teacher_save_attendance(uuid, uuid, date, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.teacher_save_attendance(uuid, uuid, date, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.service_claim_attendance_email_notifications(p_limit integer DEFAULT 10)
RETURNS TABLE(outbox_id uuid, recipients text[], message text, student_name text, roll_number text, subject text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT o.id FROM public.attendance_notification_outbox o
    WHERE o.channel = 'email' AND o.status IN ('pending', 'failed') AND o.attempts < 5
    ORDER BY o.created_at FOR UPDATE SKIP LOCKED
    LIMIT greatest(1, least(coalesce(p_limit, 10), 25))
  ), claimed AS (
    UPDATE public.attendance_notification_outbox o
    SET status = 'processing', attempts = attempts + 1, updated_at = now()
    FROM candidates c WHERE o.id = c.id
    RETURNING o.id, o.recipients, o.message, o.student_id, o.attendance_record_id
  )
  SELECT c.id, c.recipients, c.message, p.full_name, s.roll_number, ats.subject
  FROM claimed c JOIN public.profiles p ON p.id = c.student_id
  JOIN public.students s ON s.user_id = c.student_id
  JOIN public.attendance_records ar ON ar.id = c.attendance_record_id
  JOIN public.attendance_sessions ats ON ats.id = ar.session_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_claim_attendance_email_notifications(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_claim_attendance_email_notifications(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.service_complete_attendance_email_notification(p_outbox_id uuid, p_success boolean, p_error text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.attendance_notification_outbox
  SET status = CASE WHEN p_success THEN 'sent' ELSE 'failed' END,
      last_error = CASE WHEN p_success THEN NULL ELSE left(coalesce(p_error, 'Email delivery failed.'), 1000) END,
      sent_at = CASE WHEN p_success THEN now() ELSE sent_at END,
      updated_at = now()
  WHERE id = p_outbox_id AND status = 'processing';
  RETURN FOUND;
END;
$function$;
REVOKE ALL ON FUNCTION public.service_complete_attendance_email_notification(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_complete_attendance_email_notification(uuid, boolean, text) TO service_role;

COMMIT;
