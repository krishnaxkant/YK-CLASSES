-- Y.K. Classes — Phase 2C: allow flexible / unconfirmed batch dates
-- Run after 202611060003_batch_calendar_and_acst_target.sql.
--
-- 12th JEE is a real intake/cohort, but its exact teaching start date is not
-- fixed yet. Keep its end date at 2028-03-31 as discussed, and leave starts_on
-- NULL until the institute confirms the actual date. ACST registration windows
-- are independent of teaching start/end dates.

begin;

-- 1. Allow a batch to have only one known date, or neither date yet.
alter table public.batches
  drop constraint if exists batches_date_range_check;

alter table public.batches
  add constraint batches_date_range_check
  check (
    starts_on is null
    or ends_on is null
    or ends_on >= starts_on
  );

-- 2. Validate only dates that are known. A start date, when entered, must
--    fall within the official academic year assigned to the cohort.
create or replace function private.validate_batch_calendar()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_year_start date;
  v_year_end date;
begin
  if new.starts_on is not null then
    select ay.starts_on, ay.ends_on
      into v_year_start, v_year_end
    from public.academic_years ay
    where ay.id = new.academic_year_id;

    if not found then
      raise exception 'The batch academic year was not found.';
    end if;

    if new.starts_on < v_year_start or new.starts_on > v_year_end then
      raise exception 'Batch start date must fall inside the official academic year selected for this batch.';
    end if;
  end if;

  if new.starts_on is not null
     and new.ends_on is not null
     and new.ends_on < new.starts_on then
    raise exception 'Batch end date cannot be before its start date.';
  end if;

  return new;
end;
$$;

revoke all on function private.validate_batch_calendar() from public, anon, authenticated;
grant execute on function private.validate_batch_calendar() to service_role;

-- 3. Correct the 12th JEE record: remove the unconfirmed February start date.
--    Keep the stated March 31, 2028 end date and remove February from its name.
update public.batches
set batch_name = '12th JEE - 2026-27 Cohort',
    starts_on = null,
    ends_on = date '2028-03-31'
where id = 'f272f122-5ad4-4915-89c7-bf972a3721a9'::uuid;

-- 4. ACST registration depends on the batch being active and its registration
--    window being open. It does NOT require teaching start/end dates to be set.
create or replace function public.api_create_acst_application_for_batch(
  p_batch_id uuid,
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
  v_course_id uuid;
  v_class_code text;
  v_application_id uuid;
  v_application_number text;
  v_created_at timestamptz;
  v_full_name text;
  v_email text;
  v_phone text;
  v_guardian_name text;
  v_guardian_phone text;
  v_school_name text;
  v_now timestamptz := now();
begin
  v_full_name := btrim(p_full_name);
  v_email := lower(btrim(p_email));
  v_phone := btrim(p_phone);
  v_guardian_name := nullif(btrim(coalesce(p_guardian_name, '')), '');
  v_guardian_phone := btrim(p_guardian_phone);
  v_school_name := nullif(btrim(coalesce(p_school_name, '')), '');

  if p_batch_id is null then
    raise exception using message = 'Please select the ACST admission batch.';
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

  -- The selected batch defines the class, course and cohort academic year.
  -- Its teaching start/end dates may still be unknown at ACST registration time.
  select b.academic_year_id, b.course_id, c.class_code
    into v_academic_year_id, v_course_id, v_class_code
  from public.batches b
  join public.courses c on c.id = b.course_id
  join public.classes cl on cl.class_code = c.class_code
  where b.id = p_batch_id
    and b.is_active = true
    and c.is_active = true
    and cl.is_active = true
    and b.registration_opens_at is not null
    and b.registration_closes_at is not null
    and v_now >= b.registration_opens_at
    and v_now <= b.registration_closes_at;

  if v_academic_year_id is null then
    raise exception using message = 'This ACST registration is not currently open or the selected batch is not configured.';
  end if;

  insert into private.acst_applications as aa (
    academic_year_id,
    class_code,
    course_id,
    target_batch_id,
    application_source,
    test_status
  ) values (
    v_academic_year_id,
    v_class_code,
    v_course_id,
    p_batch_id,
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

revoke all on function public.api_create_acst_application_for_batch(
  uuid, text, date, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.api_create_acst_application_for_batch(
  uuid, text, date, text, text, text, text, text
) to service_role;

comment on column public.batches.starts_on is
  'Optional actual teaching start date. May remain NULL until the institute confirms the date.';
comment on column public.batches.ends_on is
  'Optional actual teaching end date. May be configured independently when known.';
comment on column public.batches.registration_opens_at is
  'ACST registration opening timestamp; independent of whether teaching dates are confirmed.';
comment on column public.batches.registration_closes_at is
  'ACST registration closing timestamp; independent of whether teaching dates are confirmed.';

commit;

-- After running, verify the 12th JEE row. Its starts_on should be NULL,
-- ends_on should be 2028-03-31, and registration dates remain NULL until set.
