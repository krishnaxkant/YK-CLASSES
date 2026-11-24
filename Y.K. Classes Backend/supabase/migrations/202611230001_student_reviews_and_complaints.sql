-- Phase 8: student review moderation and student complaints workflow.
BEGIN;

ALTER TABLE public.reviews
  ADD COLUMN IF NOT EXISTS enrollment_id uuid REFERENCES public.enrollments(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS reviews_student_enrollment_uidx
  ON public.reviews(student_id, enrollment_id)
  WHERE enrollment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS reviews_pending_created_idx
  ON public.reviews(created_at DESC)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.student_complaints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE RESTRICT,
  enrollment_id uuid REFERENCES public.enrollments(id) ON DELETE RESTRICT,
  course_label text NOT NULL,
  category text NOT NULL CHECK (category IN ('academic', 'faculty', 'fees', 'facilities', 'schedule', 'other')),
  subject text NOT NULL CHECK (char_length(btrim(subject)) BETWEEN 4 AND 160),
  description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 10 AND 3000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'resolved', 'rejected')),
  admin_note text,
  handled_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS student_complaints_status_created_idx
  ON public.student_complaints(status, created_at DESC);
CREATE INDEX IF NOT EXISTS student_complaints_student_created_idx
  ON public.student_complaints(student_id, created_at DESC);
ALTER TABLE public.student_complaints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.student_complaints FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.student_complaints TO service_role;

COMMIT;
