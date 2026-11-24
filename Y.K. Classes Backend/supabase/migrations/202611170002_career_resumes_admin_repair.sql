-- Careers resume table + Admin status tracking repair.
-- Safe to run more than once. Preserves all existing resume rows and private files.
BEGIN;

CREATE TABLE IF NOT EXISTS public.career_resumes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  applicant_name text NOT NULL,
  email text NOT NULL,
  phone text NOT NULL,
  original_file_name text NOT NULL,
  mime_type text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 2097152),
  storage_path text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.career_resumes
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS status_updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS admin_notes text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.career_resumes'::regclass
      AND conname = 'career_resumes_status_check'
  ) THEN
    ALTER TABLE public.career_resumes
      ADD CONSTRAINT career_resumes_status_check
      CHECK (status IN ('new', 'under_review', 'shortlisted', 'rejected', 'contacted'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS career_resumes_created_at_idx
  ON public.career_resumes (created_at DESC);
CREATE INDEX IF NOT EXISTS career_resumes_status_created_at_idx
  ON public.career_resumes (status, created_at DESC);

ALTER TABLE public.career_resumes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.career_resumes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.career_resumes TO service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'career-resumes',
  'career-resumes',
  false,
  2097152,
  ARRAY[
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ]
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  public = false,
  file_size_limit = 2097152,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

COMMIT;
