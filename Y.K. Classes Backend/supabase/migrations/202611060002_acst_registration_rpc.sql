-- Y.K. Classes — Phase 2A: secure ACST registration RPC
-- Adds a public-schema RPC so the server can create private-schema records
-- without exposing the private schema through the Supabase Data API.
-- Run once after 202611060001_acst_scholarship.sql.

begin;

create or replace function public.api_create_acst_application(
  p_class_code text,
  p_course_id uuid,
  p_full_name text,
  p_date_of_birth date,
  p_email text,
  p_phone text,
  p_guardian_name text,
  p_guardian_phone text,
  p_school_name text
)
returns table (
  application_id uuid,
  application_number text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_academic_year_id uuid;
  v_application_id uuid;
  v_application_number text;
  v_created_at timestamptz;
  v_full_name text;
  v_email text;
  v_phone text;
  v_guardian_name text;
  v_guardian_phone text;
  v_school_name text;
begin
  -- Normalize form values before validation and storage.
  v_full_name := btrim(p_full_name);
  v_email := lower(btrim(p_email));
  v_phone := btrim(p_phone);
  v_guardian_name := nullif(btrim(coalesce(p_guardian_name, '')), '');
  v_guardian_phone := btrim(p_guardian_phone);
  v_school_name := nullif(btrim(coalesce(p_school_name, '')), '');

  if p_class_code is null or btrim(p_class_code) = '' then
    raise exception using message = 'Please select a class.';
  end if;

  if p_course_id is null then
    raise exception using message = 'Please select a course.';
  end if;

  if v_full_name is null or char_length(v_full_name) < 2 or char_length(v_full_name) > 120 then
    raise exception using message = 'Enter a valid student name.';
  end if;

  if p_date_of_birth is null
     or p_date_of_birth < date '1900-01-01'
     or p_date_of_birth > current_date then
    raise exception using message = 'Enter a valid date of birth.';
  end if;

  if v_email is null
     or char_length(v_email) > 254
     or v_email !~* '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+$' then
    raise exception using message = 'Enter a valid email address.';
  end if;

  if v_phone is null or v_phone !~ '^[0-9+() .-]{7,20}$' then
    raise exception using message = 'Enter a valid student phone number.';
  end if;

  if v_guardian_phone is null or v_guardian_phone !~ '^[0-9+() .-]{7,20}$' then
    raise exception using message = 'Enter a valid guardian phone number.';
  end if;

  if v_guardian_name is not null and char_length(v_guardian_name) > 120 then
    raise exception using message = 'Guardian name is too long.';
  end if;

  if v_school_name is not null and char_length(v_school_name) > 160 then
    raise exception using message = 'School name is too long.';
  end if;

  -- The form cannot choose a different academic year. It always uses the
  -- single academic year marked current by the institute.
  select ay.id
    into v_academic_year_id
  from public.academic_years ay
  where ay.is_current = true
  limit 1;

  if v_academic_year_id is null then
    raise exception using message = 'ACST registration is not available because no current academic year is configured.';
  end if;

  -- Ensure the selected class and course are both active and correctly linked.
  if not exists (
    select 1
    from public.classes c
    where c.class_code = p_class_code
      and c.is_active = true
  ) then
    raise exception using message = 'The selected class is not available.';
  end if;

  if not exists (
    select 1
    from public.courses c
    where c.id = p_course_id
      and c.class_code = p_class_code
      and c.is_active = true
  ) then
    raise exception using message = 'The selected course is not available for this class.';
  end if;

  insert into private.acst_applications as aa (
    academic_year_id,
    class_code,
    course_id,
    application_source,
    test_status
  ) values (
    v_academic_year_id,
    p_class_code,
    p_course_id,
    'website',
    'registered'
  )
  returning aa.id, aa.application_number, aa.created_at
    into v_application_id, v_application_number, v_created_at;

  insert into private.acst_applicant_details (
    application_id,
    full_name,
    date_of_birth,
    email,
    phone,
    guardian_name,
    guardian_phone,
    school_name
  ) values (
    v_application_id,
    v_full_name,
    p_date_of_birth,
    v_email,
    v_phone,
    v_guardian_name,
    v_guardian_phone,
    v_school_name
  );

  return query
  select v_application_id, v_application_number, v_created_at;
end;
$$;

revoke all on function public.api_create_acst_application(
  text, uuid, text, date, text, text, text, text, text
) from public, anon, authenticated;

grant execute on function public.api_create_acst_application(
  text, uuid, text, date, text, text, text, text, text
) to service_role;

commit;

-- Notes:
-- 1. Keep the private schema unexposed in Supabase API Settings.
-- 2. Call this function only from the trusted Node backend using the
--    server-side service-role/secret Supabase key.
-- 3. The RPC uses the academic year marked is_current = true. Configure one
--    current academic year before enabling public ACST registration.
-- 4. This RPC creates the ACST application only. OTP/result, staff marks,
--    scholarship policy, admission conversion, and payment routes are separate.
