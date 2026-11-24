-- Phase 6: teacher/batch timetable assignments and collision-safe scheduling.
BEGIN;

ALTER TABLE public.timetable_entries
  ADD COLUMN IF NOT EXISTS teacher_id uuid REFERENCES public.teachers(user_id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS course_id uuid REFERENCES public.courses(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS class_code text REFERENCES public.classes(class_code) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;

UPDATE public.timetable_entries te
SET course_id = b.course_id, class_code = c.class_code
FROM public.batches b JOIN public.courses c ON c.id = b.course_id
WHERE te.batch_id = b.id AND (te.course_id IS NULL OR te.class_code IS NULL);

CREATE INDEX IF NOT EXISTS timetable_entries_teacher_day_idx
  ON public.timetable_entries(teacher_id, day_of_week, starts_at)
  WHERE is_active IS TRUE;
CREATE INDEX IF NOT EXISTS timetable_entries_batch_day_idx
  ON public.timetable_entries(batch_id, day_of_week, starts_at)
  WHERE is_active IS TRUE;

CREATE OR REPLACE FUNCTION public.admin_create_timetable_entry(
  p_actor_id uuid,
  p_teacher_id uuid,
  p_batch_id uuid,
  p_subject text,
  p_day_of_week smallint,
  p_starts_at time,
  p_ends_at time,
  p_room_label text DEFAULT NULL,
  p_valid_from date DEFAULT NULL,
  p_valid_until date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_batch record;
  v_teacher public.teachers%ROWTYPE;
  v_entry_id uuid;
  v_first_occurrence date;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  IF p_day_of_week IS NULL OR p_day_of_week NOT BETWEEN 0 AND 6 OR p_starts_at IS NULL OR p_ends_at IS NULL OR p_ends_at <= p_starts_at THEN
    RAISE EXCEPTION 'Select a valid weekday and a class end time later than its start time.';
  END IF;
  IF p_valid_from IS NOT NULL AND p_valid_until IS NOT NULL AND p_valid_until < p_valid_from THEN
    RAISE EXCEPTION 'The timetable end date cannot be earlier than its start date.';
  END IF;
  IF p_valid_from IS NOT NULL AND p_valid_until IS NOT NULL THEN
    v_first_occurrence := p_valid_from + ((p_day_of_week - extract(dow FROM p_valid_from)::integer + 7) % 7);
    IF v_first_occurrence > p_valid_until THEN RAISE EXCEPTION 'The selected weekday does not occur within the timetable validity dates.'; END IF;
  END IF;
  IF nullif(btrim(p_subject), '') IS NULL THEN RAISE EXCEPTION 'Select a subject.'; END IF;

  SELECT * INTO v_teacher FROM public.teachers WHERE user_id = p_teacher_id AND is_active IS TRUE FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Select an active faculty member.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM unnest(v_teacher.subjects) AS subject_name WHERE lower(btrim(subject_name)) = lower(btrim(p_subject))) THEN
    RAISE EXCEPTION 'The selected faculty member is not assigned this subject.';
  END IF;

  SELECT b.id, b.course_id, b.batch_name, b.batch_type, c.class_code, c.course_name
    INTO v_batch
  FROM public.batches b JOIN public.courses c ON c.id = b.course_id
  WHERE b.id = p_batch_id AND b.is_active IS TRUE AND c.is_active IS TRUE
  FOR UPDATE OF b;
  IF NOT FOUND THEN RAISE EXCEPTION 'Select an active batch and course.'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.timetable_entries te
    WHERE te.is_active IS TRUE AND te.day_of_week = p_day_of_week
      AND (te.batch_id = p_batch_id OR te.teacher_id = p_teacher_id)
      AND te.starts_at < p_ends_at AND te.ends_at > p_starts_at
      AND coalesce(te.valid_from, '-infinity'::date) <= coalesce(p_valid_until, 'infinity'::date)
      AND coalesce(te.valid_until, 'infinity'::date) >= coalesce(p_valid_from, '-infinity'::date)
  ) THEN
    RAISE EXCEPTION 'Schedule conflict: this batch or faculty member already has an overlapping class during the selected dates and time.';
  END IF;

  INSERT INTO public.timetable_entries(
    batch_id, subject, day_of_week, starts_at, ends_at, room_label,
    valid_from, valid_until, created_by, teacher_id, course_id, class_code, is_active
  ) VALUES (
    p_batch_id, btrim(p_subject), p_day_of_week, p_starts_at, p_ends_at, nullif(btrim(coalesce(p_room_label, '')), ''),
    p_valid_from, p_valid_until, p_actor_id, p_teacher_id, v_batch.course_id, v_batch.class_code, true
  ) RETURNING id INTO v_entry_id;

  RETURN jsonb_build_object('success', true, 'entryId', v_entry_id, 'classCode', v_batch.class_code,
    'courseName', v_batch.course_name, 'batchName', v_batch.batch_name,
    'message', 'Class assignment saved. It is now available in the Staff Portal and Student timetable.');
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_create_timetable_entry(uuid, uuid, uuid, text, smallint, time, time, text, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_create_timetable_entry(uuid, uuid, uuid, text, smallint, time, time, text, date, date) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_set_timetable_entry_active(
  p_actor_id uuid,
  p_entry_id uuid,
  p_is_active boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  UPDATE public.timetable_entries SET is_active = p_is_active, updated_at = now()
  WHERE id = p_entry_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Class assignment not found.'; END IF;
  RETURN jsonb_build_object('success', true, 'isActive', p_is_active);
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_set_timetable_entry_active(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_timetable_entry_active(uuid, uuid, boolean) TO service_role;

COMMIT;
