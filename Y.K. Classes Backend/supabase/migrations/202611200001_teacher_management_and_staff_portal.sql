-- Phase 5: teacher account metadata and faculty audit history.
BEGIN;

CREATE SEQUENCE IF NOT EXISTS public.teacher_employee_number_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS private.teacher_private_details (
  teacher_id uuid PRIMARY KEY REFERENCES public.teachers(user_id) ON DELETE RESTRICT,
  mobile text NOT NULL,
  contact_email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.teacher_private_details ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.teacher_private_details FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON private.teacher_private_details TO service_role;
GRANT USAGE ON SCHEMA private TO service_role;

CREATE TABLE IF NOT EXISTS public.teacher_lifecycle_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id uuid NOT NULL REFERENCES public.teachers(user_id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN ('created', 'deactivated', 'reactivated')),
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS teacher_lifecycle_events_teacher_created_idx
  ON public.teacher_lifecycle_events(teacher_id, created_at DESC);
ALTER TABLE public.teacher_lifecycle_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.teacher_lifecycle_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.teacher_lifecycle_events TO service_role;

CREATE OR REPLACE FUNCTION public.admin_create_teacher_record(
  p_actor_id uuid,
  p_teacher_id uuid,
  p_full_name text,
  p_email text,
  p_mobile text,
  p_subjects text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_employee_code text;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  IF p_teacher_id IS NULL OR nullif(btrim(p_full_name), '') IS NULL OR nullif(btrim(p_email), '') IS NULL
     OR nullif(btrim(p_mobile), '') IS NULL OR coalesce(array_length(p_subjects, 1), 0) = 0 THEN
    RAISE EXCEPTION 'Teacher name, email, mobile and at least one subject are required.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_teacher_id) THEN RAISE EXCEPTION 'Teacher authentication profile was not created.'; END IF;
  v_employee_code := 'YK-TCH-' || to_char(current_date, 'YY') || '-' || lpad(nextval('public.teacher_employee_number_seq')::text, 4, '0');
  UPDATE public.profiles SET full_name = btrim(p_full_name), role = 'teacher', is_active = true, updated_at = now()
  WHERE id = p_teacher_id;
  INSERT INTO public.teachers(user_id, employee_code, subjects, joined_on, is_active)
  VALUES (p_teacher_id, v_employee_code, ARRAY(SELECT DISTINCT btrim(subject) FROM unnest(p_subjects) AS subjects(subject) WHERE btrim(subject) <> ''), current_date, true);
  INSERT INTO private.teacher_private_details(teacher_id, mobile, contact_email)
  VALUES (p_teacher_id, btrim(p_mobile), lower(btrim(p_email)));
  INSERT INTO public.teacher_lifecycle_events(teacher_id, event_type, actor_user_id, details)
  VALUES (p_teacher_id, 'created', p_actor_id, jsonb_build_object('employee_code', v_employee_code, 'subjects', p_subjects));
  RETURN jsonb_build_object('success', true, 'employeeCode', v_employee_code, 'teacherId', p_teacher_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_create_teacher_record(uuid, uuid, text, text, text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_create_teacher_record(uuid, uuid, text, text, text, text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_set_teacher_active(
  p_actor_id uuid,
  p_teacher_id uuid,
  p_is_active boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_previous boolean;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.is_active IS TRUE) THEN
    RAISE EXCEPTION 'Active administrator access is required.';
  END IF;
  SELECT is_active INTO v_previous FROM public.teachers WHERE user_id = p_teacher_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Teacher not found.'; END IF;
  IF v_previous IS DISTINCT FROM p_is_active THEN
    UPDATE public.teachers SET is_active = p_is_active, updated_at = now() WHERE user_id = p_teacher_id;
    UPDATE public.profiles SET is_active = p_is_active, updated_at = now() WHERE id = p_teacher_id;
    INSERT INTO public.teacher_lifecycle_events(teacher_id, event_type, actor_user_id, details)
    VALUES (p_teacher_id, CASE WHEN p_is_active THEN 'reactivated' ELSE 'deactivated' END, p_actor_id, '{}'::jsonb);
  END IF;
  RETURN jsonb_build_object('success', true, 'isActive', p_is_active);
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_set_teacher_active(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_teacher_active(uuid, uuid, boolean) TO service_role;

COMMIT;
