-- Migration: Add subject column to career_resumes
BEGIN;

ALTER TABLE public.career_resumes
  ADD COLUMN IF NOT EXISTS subject text;

COMMIT;
