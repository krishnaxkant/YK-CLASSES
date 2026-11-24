-- Migration: Add demo_invited and hired statuses to career_resumes
BEGIN;

ALTER TABLE public.career_resumes DROP CONSTRAINT IF EXISTS career_resumes_status_check;

ALTER TABLE public.career_resumes
  ADD CONSTRAINT career_resumes_status_check
  CHECK (status IN ('new', 'under_review', 'shortlisted', 'rejected', 'contacted', 'demo_invited', 'hired'));

COMMIT;
