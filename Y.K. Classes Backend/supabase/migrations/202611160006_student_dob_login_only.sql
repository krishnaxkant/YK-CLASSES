-- Retire the legacy email OTP challenge flow. Student Portal now authenticates
-- with the dedicated server-side roll-number + DDMMYYYY DOB RPC only.
BEGIN;
DROP FUNCTION IF EXISTS public.api_create_student_login_challenge(text, date, text);
DROP FUNCTION IF EXISTS public.api_verify_student_login_challenge(uuid, text);
DROP TABLE IF EXISTS private.student_login_challenges;
COMMIT;
