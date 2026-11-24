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
ALTER TABLE public.career_resumes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.career_resumes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.career_resumes TO service_role;
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('career-resumes', 'career-resumes', false, 2097152,
  ARRAY['application/pdf','application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = 2097152,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
COMMIT;
