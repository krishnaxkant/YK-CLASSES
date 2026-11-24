-- Attendance correction audit trail. Non-destructive: preserves existing attendance rows.
BEGIN;

CREATE TABLE IF NOT EXISTS public.attendance_record_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_record_id uuid NOT NULL REFERENCES public.attendance_records(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL REFERENCES public.attendance_sessions(id) ON DELETE RESTRICT,
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  previous_status public.attendance_status,
  new_status public.attendance_status NOT NULL,
  changed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  change_type text NOT NULL CHECK (change_type IN ('submitted', 'corrected')),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS attendance_record_audit_initial_uidx
  ON public.attendance_record_audit(attendance_record_id) WHERE change_type = 'submitted';
CREATE INDEX IF NOT EXISTS attendance_record_audit_session_changed_idx
  ON public.attendance_record_audit(session_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS attendance_record_audit_student_changed_idx
  ON public.attendance_record_audit(student_id, changed_at DESC);

ALTER TABLE public.attendance_record_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_record_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.attendance_record_audit TO service_role;

CREATE OR REPLACE FUNCTION public.audit_attendance_record_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.attendance_record_audit(
      attendance_record_id, session_id, student_id, previous_status, new_status, changed_by, change_type
    ) VALUES (
      NEW.id, NEW.session_id, NEW.student_id, NULL, NEW.status, NEW.marked_by, 'submitted'
    );
  ELSIF OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO public.attendance_record_audit(
      attendance_record_id, session_id, student_id, previous_status, new_status, changed_by, change_type
    ) VALUES (
      NEW.id, NEW.session_id, NEW.student_id, OLD.status, NEW.status, NEW.marked_by, 'corrected'
    );
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS attendance_record_audit_trigger ON public.attendance_records;
CREATE TRIGGER attendance_record_audit_trigger
AFTER INSERT OR UPDATE OF status ON public.attendance_records
FOR EACH ROW EXECUTE FUNCTION public.audit_attendance_record_change();

REVOKE ALL ON FUNCTION public.audit_attendance_record_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.audit_attendance_record_change() TO service_role;

-- Backfill the original submission event for existing attendance rows without
-- changing the source records or inventing any correction events.
INSERT INTO public.attendance_record_audit(
  attendance_record_id, session_id, student_id, previous_status, new_status,
  changed_by, change_type, changed_at
)
SELECT ar.id, ar.session_id, ar.student_id, NULL, ar.status,
       ar.marked_by, 'submitted', coalesce(ar.marked_at, now())
FROM public.attendance_records ar
ON CONFLICT DO NOTHING;

COMMIT;
