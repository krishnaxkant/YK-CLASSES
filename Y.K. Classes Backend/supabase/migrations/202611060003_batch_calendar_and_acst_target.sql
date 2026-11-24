-- Y.K. Classes — Phase 2B: batch calendar and ACST target-batch registration
-- Additive migration. Run after:
--   202611050001_initial_schema.sql
--   202611060001_acst_scholarship_fixed.sql
--   202611060002_acst_registration_rpc.sql
--
-- Key rule:
--   public.batches.academic_year_id identifies the official academic year
--   in which the batch STARTS. The batch may continue beyond that year-end.
--   Example: Class 12 JEE starts 2027-02-01 (within 2026-27) and ends
--   2028-03-31. Its academic_year_id remains 2026-27; the batch end date
--   is independent and is NOT forced to 2027-03-31 or 2028-01-31.
--
-- ACST registration is now tied to a preconfigured target batch, not merely
-- to whichever academic_years row happens to have is_current = true.

begin;

-- -----------------------------------------------------------------------------
-- 1. Add actual teaching-batch and registration-window dates
-- -----------------------------------------------------------------------------

alter table public.batches
  add column if not exists starts_on date,
  add column if not exists ends_on date,
  add column if not exists registration_opens_at timestamptz,
  add column if not exists registration_closes_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.batches'::regclass
      and conname = 'batches_date_range_check'
  ) then
    alter table public.batches
      add constraint batches_date_range_check
      check (
        (starts_on is null and ends_on is null)
        or
        (starts_on is not null and ends_on is not null and ends_on >= starts_on)
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.batches'::regclass
      and conname = 'batches_registration_window_check'
  ) then
    alter table public.batches
      add constraint batches_registration_window_check
      check (
        (registration_opens_at is null and registration_closes_at is null)
        or
        (
          registration_opens_at is not null
          and registration_closes_at is not null
          and registration_closes_at > registration_opens_at
        )
      );
  end if;
end;
$$;

comment on column public.batches.academic_year_id is
  'Official academic year in which this batch starts. A batch may end after this academic year ends.';
comment on column public.batches.starts_on is
  'Actual teaching start date. Must fall within the official academic year referenced by academic_year_id.';
comment on column public.batches.ends_on is
  'Actual teaching end date. May fall in a later official academic year.';
comment on column public.batches.registration_opens_at is
  'Timestamp when ACST/admission registration for this batch opens.';
comment on column public.batches.registration_closes_at is
  'Timestamp when ACST/admission registration for this batch closes.';
comment on column public.fee_plans.academic_year_id is
  'Cohort-start academic year for this course fee plan. tuition_fee_paise is the configured tuition amount for that course intake; it is not automatically reset at the official year boundary.';
comment on column public.enrollments.academic_year_id is
  'Cohort-start academic year associated with this enrollment; it does not imply the batch ends on that academic-year end date.';

-- Keep the official-year relationship meaningful: the batch start date must
-- fall inside its referenced official academic year, but its end date may go
-- beyond that academic year's end.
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
  if new.starts_on is null and new.ends_on is null then
    return new;
  end if;

  if new.starts_on is null or new.ends_on is null then
    raise exception 'Both batch start date and batch end date are required.';
  end if;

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

  if new.ends_on < new.starts_on then
    raise exception 'Batch end date cannot be before its start date.';
  end if;

  return new;
end;
$$;

drop trigger if exists batches_validate_calendar on public.batches;
create trigger batches_validate_calendar
before insert or update of academic_year_id, starts_on, ends_on
on public.batches
for each row execute function private.validate_batch_calendar();

revoke all on function private.validate_batch_calendar() from public, anon, authenticated;
grant execute on function private.validate_batch_calendar() to service_role;

create index if not exists batches_course_dates_idx
  on public.batches (course_id, starts_on, ends_on);

-- -----------------------------------------------------------------------------
-- 2. Link each ACST application to the exact batch/intake it targets
-- -----------------------------------------------------------------------------

alter table private.acst_applications
  add column if not exists target_batch_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'private.acst_applications'::regclass
      and conname = 'acst_applications_target_batch_fk'
  ) then
    alter table private.acst_applications
      add constraint acst_applications_target_batch_fk
      foreign key (target_batch_id)
      references public.batches(id)
      on delete restrict;
  end if;
end;
$$;

create index if not exists acst_applications_target_batch_idx
  on private.acst_applications (target_batch_id, created_at desc);

comment on column private.acst_applications.target_batch_id is
  'The exact future teaching batch/intake for which the applicant is taking ACST.';

-- -----------------------------------------------------------------------------
-- 3. New registration RPC: accepts a target batch, not a current academic year
-- -----------------------------------------------------------------------------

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

  -- The batch defines the exact class, course, and cohort-start academic year.
  -- Registration is allowed only while its configured window is open.
  select b.academic_year_id, b.course_id, c.class_code
    into v_academic_year_id, v_course_id, v_class_code
  from public.batches b
  join public.courses c on c.id = b.course_id
  join public.classes cl on cl.class_code = c.class_code
  where b.id = p_batch_id
    and b.is_active = true
    and c.is_active = true
    and cl.is_active = true
    and b.starts_on is not null
    and b.ends_on is not null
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

-- Disable the earlier RPC that selected the academic year via is_current.
-- This prevents the old endpoint from creating applications without a target
-- batch. The backend must switch to api_create_acst_application_for_batch.
revoke all on function public.api_create_acst_application(
  text, uuid, text, date, text, text, text, text, text
) from public, anon, authenticated, service_role;

commit;

-- AFTER RUNNING:
-- 1. Configure each planned batch with starts_on, ends_on,
--    registration_opens_at, and registration_closes_at.
-- 2. academic_year_id must reference the official year containing starts_on.
--    ends_on may extend beyond that year's ends_on.
-- 3. Configure the global scholarship policy for the same cohort-start
--    academic_year_id before staff enter ACST marks.
-- 4. Update the Node backend to call api_create_acst_application_for_batch
--    and send p_batch_id. Do not keep calling the old current-year RPC.
-- 5. Keep private schema out of the Supabase exposed API schemas.
