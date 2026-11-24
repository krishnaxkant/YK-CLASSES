-- Y.K. Classes — Phase 1: ACST + global scholarship slabs
-- Additive migration. Does NOT recreate or delete the existing 17 public tables.
-- Run once, after the original 202611050001_initial_schema.sql migration.
--
-- Policy decisions encoded here:
--   * One GLOBAL scholarship policy per academic-year version (same slabs for
--     every class/course in that academic year).
--   * Scholarship is based on fixed score thresholds (slabs).
--   * Only active admin users can create/change scholarship policies and slabs.
--   * Authorized admin/teacher users enter and publish ACST marks.
--   * Scholarship is awarded automatically when a result is saved.
--   * Scholarship applies to tuition only; registration fee is not discounted.
--   * Published results and their awarded scholarship are immutable.
--   * Private ACST/application data is server-only; fee summaries are readable
--     by the owning student (or admin) through RLS.

begin;

create schema if not exists private;
grant usage on schema private to service_role;

-- -----------------------------------------------------------------------------
-- 1. ACST applications and private applicant details
-- -----------------------------------------------------------------------------

-- Supporting composite key: ensures the selected course belongs to the
-- selected class, rather than merely validating each ID independently.
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.courses'::regclass
      and conname = 'courses_id_class_code_key'
  ) then
    alter table public.courses
      add constraint courses_id_class_code_key unique (id, class_code);
  end if;
end;
$$;

create table private.acst_applications (
  id uuid primary key default gen_random_uuid(),
  application_number text not null unique default (
    'ACST' || to_char(current_date, 'YY') || '-' ||
    upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12))
  ),
  academic_year_id uuid not null references public.academic_years(id),
  class_code text not null references public.classes(class_code),
  course_id uuid not null,
  application_source text not null default 'website'
    check (application_source in ('website', 'admin')),
  test_date date,
  test_status text not null default 'registered'
    check (test_status in ('registered', 'scheduled', 'appeared', 'absent', 'cancelled')),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint acst_applications_course_class_fk
    foreign key (course_id, class_code) references public.courses(id, class_code),
  check (
    (application_source = 'website' and created_by is null)
    or (application_source = 'admin' and created_by is not null)
  )
);

create table private.acst_applicant_details (
  application_id uuid primary key
    references private.acst_applications(id) on delete cascade,
  full_name text not null,
  date_of_birth date not null,
  email text not null,
  phone text not null,
  guardian_name text,
  guardian_phone text not null,
  school_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index acst_applications_year_class_status_idx
  on private.acst_applications (academic_year_id, class_code, test_status, created_at desc);
create index acst_applications_course_idx
  on private.acst_applications (course_id, created_at desc);

-- Link formal admissions to the exact ACST application. Nullable for legacy or
-- exceptional admissions that did not originate from ACST.
alter table public.admission_applications
  add column acst_application_id uuid;

alter table public.admission_applications
  add constraint admission_applications_acst_application_fk
  foreign key (acst_application_id)
  references private.acst_applications(id);

create unique index admission_applications_acst_application_uidx
  on public.admission_applications (acst_application_id)
  where acst_application_id is not null;

-- -----------------------------------------------------------------------------
-- 2. ACST results
-- -----------------------------------------------------------------------------

create table private.acst_results (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null unique
    references private.acst_applications(id) on delete restrict,
  marks_obtained numeric(8,2) not null check (marks_obtained >= 0),
  total_marks numeric(8,2) not null check (total_marks > 0),
  percentage numeric(5,2) generated always as
    (round((marks_obtained / total_marks) * 100, 2)) stored,
  entered_by uuid not null references public.profiles(id),
  published_by uuid references public.profiles(id),
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (marks_obtained <= total_marks),
  check (percentage between 0 and 100),
  check (
    (published_at is null and published_by is null)
    or
    (published_at is not null and published_by is not null)
  )
);

create index acst_results_published_idx
  on private.acst_results (published_at desc);

-- -----------------------------------------------------------------------------
-- 3. Global scholarship policy and slabs
--    A policy is versioned per academic year. The active policy is global for
--    every class and course in that academic year.
-- -----------------------------------------------------------------------------

create table private.scholarship_policies (
  id uuid primary key default gen_random_uuid(),
  academic_year_id uuid not null references public.academic_years(id),
  version integer not null check (version > 0),
  is_active boolean not null default false,
  created_by uuid not null references public.profiles(id),
  updated_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (academic_year_id, version)
);

create unique index scholarship_policies_one_active_per_year_uidx
  on private.scholarship_policies (academic_year_id)
  where is_active = true;

create table private.scholarship_slabs (
  id uuid primary key default gen_random_uuid(),
  policy_id uuid not null
    references private.scholarship_policies(id) on delete restrict,
  minimum_percentage numeric(5,2) not null
    check (minimum_percentage between 0 and 100),
  discount_percentage numeric(5,2) not null
    check (discount_percentage between 0 and 100),
  created_by uuid not null references public.profiles(id),
  updated_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (policy_id, minimum_percentage)
);

create index scholarship_slabs_policy_threshold_idx
  on private.scholarship_slabs (policy_id, minimum_percentage desc);

-- An active policy must have a 0% floor slab. Create the policy inactive,
-- insert all its slabs, then activate it.
create or replace function private.validate_scholarship_policy_activation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.is_active and not exists (
    select 1
    from private.scholarship_slabs s
    where s.policy_id = new.id
      and s.minimum_percentage = 0
  ) then
    raise exception 'An active scholarship policy must contain a 0% minimum slab.';
  end if;
  return new;
end;
$$;

create trigger scholarship_policy_activation_guard
before insert or update on private.scholarship_policies
for each row execute function private.validate_scholarship_policy_activation();

-- -----------------------------------------------------------------------------
-- 4. Automatic scholarship awards
--    Awards store snapshots so future policy versions do not change an old
--    student's already-published scholarship.
-- -----------------------------------------------------------------------------

create table private.scholarship_awards (
  id uuid primary key default gen_random_uuid(),
  acst_result_id uuid not null unique
    references private.acst_results(id) on delete restrict,
  policy_id uuid not null
    references private.scholarship_policies(id) on delete restrict,
  slab_id uuid not null
    references private.scholarship_slabs(id) on delete restrict,
  score_percentage numeric(5,2) not null
    check (score_percentage between 0 and 100),
  minimum_percentage_applied numeric(5,2) not null
    check (minimum_percentage_applied between 0 and 100),
  discount_percentage numeric(5,2) not null
    check (discount_percentage between 0 and 100),
  awarded_at timestamptz not null default now()
);

create index scholarship_awards_policy_idx
  on private.scholarship_awards (policy_id, awarded_at desc);

-- Only active admins may edit policy headers.
create or replace function private.require_admin_actor(p_actor_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_actor_id is null or not exists (
    select 1
    from public.profiles p
    where p.id = p_actor_id
      and p.role = 'admin'::public.app_role
      and p.is_active = true
  ) then
    raise exception 'Only an active Y.K. Classes admin can change scholarship policies.';
  end if;
end;
$$;

create or replace function private.require_staff_actor(p_actor_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_actor_id is null or not exists (
    select 1
    from public.profiles p
    where p.id = p_actor_id
      and p.role in ('admin'::public.app_role, 'teacher'::public.app_role)
      and p.is_active = true
  ) then
    raise exception 'Only an active Y.K. Classes admin or teacher can enter/publish ACST results.';
  end if;
end;
$$;

create or replace function private.guard_scholarship_policy_admin()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    perform private.require_admin_actor(new.created_by);
  else
    perform private.require_admin_actor(new.updated_by);
    if exists (
      select 1
      from private.scholarship_awards a
      where a.policy_id = old.id
    ) and (
      new.academic_year_id is distinct from old.academic_year_id
      or new.version is distinct from old.version
    ) then
      raise exception 'A scholarship policy with existing awards cannot change its academic year or version.';
    end if;
  end if;
  return new;
end;
$$;

create trigger scholarship_policy_admin_guard
before insert or update on private.scholarship_policies
for each row execute function private.guard_scholarship_policy_admin();

create or replace function private.guard_scholarship_slab_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_policy_id uuid;
  v_is_active boolean;
  v_actor_id uuid;
begin
  if tg_op = 'DELETE' then
    v_policy_id := old.policy_id;
    v_actor_id := old.updated_by;
  elsif tg_op = 'UPDATE' then
    if new.policy_id is distinct from old.policy_id then
      raise exception 'A scholarship slab cannot be moved to another policy.';
    end if;
    v_policy_id := new.policy_id;
    v_actor_id := new.updated_by;
  else
    v_policy_id := new.policy_id;
    v_actor_id := new.created_by;
  end if;

  perform private.require_admin_actor(v_actor_id);

  select p.is_active into v_is_active
  from private.scholarship_policies p
  where p.id = v_policy_id
  for update;

  if not found then
    raise exception 'Scholarship policy not found.';
  end if;

  if v_is_active then
    raise exception 'Deactivate this policy before editing its slabs.';
  end if;

  if exists (
    select 1 from private.scholarship_awards a where a.policy_id = v_policy_id
  ) then
    raise exception 'This policy already has awarded scholarships. Create a new policy version instead.';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create trigger scholarship_slab_admin_and_freeze_guard
before insert or update or delete on private.scholarship_slabs
for each row execute function private.guard_scholarship_slab_change();

-- Automatically choose the highest minimum_percentage threshold that is <=
-- the result percentage, then persist the approved award.
create or replace function private.assign_acst_scholarship_award()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_academic_year_id uuid;
  v_policy_id uuid;
  v_slab_id uuid;
  v_minimum_percentage numeric(5,2);
  v_discount_percentage numeric(5,2);
begin
  select a.academic_year_id
    into v_academic_year_id
  from private.acst_applications a
  where a.id = new.application_id;

  if v_academic_year_id is null then
    raise exception 'ACST application or academic year not found.';
  end if;

  select p.id, s.id, s.minimum_percentage, s.discount_percentage
    into v_policy_id, v_slab_id, v_minimum_percentage, v_discount_percentage
  from private.scholarship_policies p
  join private.scholarship_slabs s on s.policy_id = p.id
  where p.academic_year_id = v_academic_year_id
    and p.is_active = true
    and s.minimum_percentage <= new.percentage
  order by s.minimum_percentage desc
  limit 1;

  if v_policy_id is null then
    raise exception 'No active scholarship policy/slab found for this ACST academic year and score.';
  end if;

  insert into private.scholarship_awards (
    acst_result_id,
    policy_id,
    slab_id,
    score_percentage,
    minimum_percentage_applied,
    discount_percentage
  ) values (
    new.id,
    v_policy_id,
    v_slab_id,
    new.percentage,
    v_minimum_percentage,
    v_discount_percentage
  )
  on conflict (acst_result_id) do update
    set policy_id = excluded.policy_id,
        slab_id = excluded.slab_id,
        score_percentage = excluded.score_percentage,
        minimum_percentage_applied = excluded.minimum_percentage_applied,
        discount_percentage = excluded.discount_percentage,
        awarded_at = now();

  return new;
end;
$$;

create trigger acst_result_auto_scholarship_award
 after insert or update of marks_obtained, total_marks on private.acst_results
 for each row execute function private.assign_acst_scholarship_award();

-- Staff-only marks entry and publish identity validation.
create or replace function private.guard_acst_result_staff_actor()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_staff_actor(new.entered_by);
  if new.published_by is not null then
    perform private.require_staff_actor(new.published_by);
  end if;
  return new;
end;
$$;

create trigger acst_result_staff_actor_guard
before insert or update on private.acst_results
for each row execute function private.guard_acst_result_staff_actor();

-- Once published, a result cannot be silently changed or unpublished.
create or replace function private.prevent_published_acst_result_edits()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.application_id is distinct from old.application_id then
    raise exception 'An ACST result cannot be moved to a different application.';
  end if;

  if old.published_at is not null and (
    new.marks_obtained is distinct from old.marks_obtained
    or new.total_marks is distinct from old.total_marks
    or new.published_at is distinct from old.published_at
    or new.published_by is distinct from old.published_by
  ) then
    raise exception 'Published ACST results are locked. Use an audited admin correction workflow if a correction is required.';
  end if;

  if new.published_at is not null and old.published_at is null and not exists (
    select 1
    from private.scholarship_awards a
    where a.acst_result_id = new.id
  ) then
    raise exception 'A result cannot be published until its scholarship award has been calculated.';
  end if;

  return new;
end;
$$;

create trigger acst_result_published_lock_guard
before update on private.acst_results
for each row execute function private.prevent_published_acst_result_edits();

-- Results can only be entered after staff mark the applicant as appeared.
create or replace function private.require_acst_appeared_before_result()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1
    from private.acst_applications a
    where a.id = new.application_id
      and a.test_status = 'appeared'
  ) then
    raise exception 'Mark the ACST applicant as appeared before entering marks.';
  end if;
  return new;
end;
$$;

create trigger acst_result_requires_appearance
before insert on private.acst_results
for each row execute function private.require_acst_appeared_before_result();

-- -----------------------------------------------------------------------------
-- 5. Admission-interest tracking and OTP challenge storage
-- -----------------------------------------------------------------------------

create table private.admission_interests (
  id uuid primary key default gen_random_uuid(),
  acst_application_id uuid not null unique
    references private.acst_applications(id) on delete restrict,
  status text not null default 'interested'
    check (status in ('interested', 'contacted', 'admission_started', 'not_interested', 'converted')),
  admin_notes text,
  contacted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table private.acst_result_access_challenges (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null
    references private.acst_applications(id) on delete cascade,
  channel text not null default 'email' check (channel = 'email'),
  otp_hash text not null,
  expires_at timestamptz not null,
  attempt_count smallint not null default 0 check (attempt_count between 0 and 5),
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index acst_result_access_challenges_app_created_idx
  on private.acst_result_access_challenges (application_id, created_at desc);

-- -----------------------------------------------------------------------------
-- 6. Student-readable fee snapshot (safe public-schema table protected by RLS)
-- -----------------------------------------------------------------------------

create table public.enrollment_fee_summaries (
  enrollment_id uuid primary key
    references public.enrollments(id) on delete cascade,
  scholarship_award_id uuid unique
    references private.scholarship_awards(id) on delete restrict,
  acst_score_percentage numeric(5,2)
    check (acst_score_percentage is null or acst_score_percentage between 0 and 100),
  base_tuition_paise bigint not null check (base_tuition_paise >= 0),
  discount_percentage numeric(5,2) not null default 0
    check (discount_percentage between 0 and 100),
  discount_amount_paise bigint not null check (discount_amount_paise >= 0),
  final_tuition_paise bigint not null check (final_tuition_paise >= 0),
  registration_fee_paise bigint not null check (registration_fee_paise >= 0),
  total_payable_paise bigint not null check (total_payable_paise >= 0),
  currency text not null default 'INR' check (currency = 'INR'),
  created_at timestamptz not null default now(),
  check (discount_amount_paise <= base_tuition_paise),
  check (
    discount_amount_paise = round(
      base_tuition_paise::numeric * discount_percentage / 100
    )::bigint
  ),
  check (final_tuition_paise = base_tuition_paise - discount_amount_paise),
  check (total_payable_paise = final_tuition_paise + registration_fee_paise),
  check (
    (scholarship_award_id is null and acst_score_percentage is null and discount_percentage = 0)
    or
    (scholarship_award_id is not null and acst_score_percentage is not null)
  )
);

-- Enforce that the fee snapshot uses the exact published award linked to this
-- enrollment's admission application. No ACST-linked admission can omit its award.
create or replace function private.validate_enrollment_fee_summary()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_acst_application_id uuid;
  v_expected_tuition bigint;
  v_expected_registration bigint;
  v_award_score numeric(5,2);
  v_award_discount numeric(5,2);
  v_award_application_id uuid;
  v_result_published_at timestamptz;
begin
  select
    aa.acst_application_id,
    fp.tuition_fee_paise,
    fp.registration_fee_paise
  into
    v_acst_application_id,
    v_expected_tuition,
    v_expected_registration
  from public.enrollments e
  join public.fee_plans fp on fp.id = e.fee_plan_id
  left join public.admission_applications aa
    on aa.id = e.admission_application_id
  where e.id = new.enrollment_id;

  if not found then
    raise exception 'Enrollment or its fee plan was not found for fee summary.';
  end if;

  if new.base_tuition_paise is distinct from v_expected_tuition
    or new.registration_fee_paise is distinct from v_expected_registration then
    raise exception 'Fee summary base tuition and registration fee must match the enrollment fee plan.';
  end if;

  if v_acst_application_id is null then
    if new.scholarship_award_id is not null
      or new.acst_score_percentage is not null
      or new.discount_percentage <> 0 then
      raise exception 'A non-ACST enrollment cannot use an ACST scholarship award.';
    end if;
  else
    if new.scholarship_award_id is null then
      raise exception 'An ACST-linked enrollment must include its scholarship award.';
    end if;

    select
      a.score_percentage,
      a.discount_percentage,
      r.application_id,
      r.published_at
    into
      v_award_score,
      v_award_discount,
      v_award_application_id,
      v_result_published_at
    from private.scholarship_awards a
    join private.acst_results r on r.id = a.acst_result_id
    where a.id = new.scholarship_award_id;

    if not found then
      raise exception 'Scholarship award not found.';
    end if;

    if v_award_application_id is distinct from v_acst_application_id
      or v_result_published_at is null then
      raise exception 'Scholarship award does not match the enrollment ACST application or its result is unpublished.';
    end if;

    if new.acst_score_percentage is distinct from v_award_score
      or new.discount_percentage is distinct from v_award_discount then
      raise exception 'Fee summary scholarship values must match the published ACST award.';
    end if;
  end if;

  return new;
end;
$$;

create trigger enrollment_fee_summary_award_match_guard
before insert or update on public.enrollment_fee_summaries
for each row execute function private.validate_enrollment_fee_summary();

alter table public.enrollment_fee_summaries enable row level security;

revoke all privileges on table public.enrollment_fee_summaries from anon, authenticated;
grant select on table public.enrollment_fee_summaries to authenticated;
grant all privileges on table public.enrollment_fee_summaries to service_role;

create policy enrollment_fee_summaries_read_owner_or_admin
on public.enrollment_fee_summaries
for select to authenticated
using (
  (select private.is_admin())
  or exists (
    select 1
    from public.enrollments e
    where e.id = enrollment_id
      and e.student_id = (select auth.uid())
  )
);

-- -----------------------------------------------------------------------------
-- 7. Updated-at triggers for mutable records
-- -----------------------------------------------------------------------------

create trigger acst_applications_set_updated_at
before update on private.acst_applications
for each row execute function private.set_updated_at();

create trigger acst_applicant_details_set_updated_at
before update on private.acst_applicant_details
for each row execute function private.set_updated_at();

create trigger acst_results_set_updated_at
before update on private.acst_results
for each row execute function private.set_updated_at();

create trigger scholarship_policies_set_updated_at
before update on private.scholarship_policies
for each row execute function private.set_updated_at();

create trigger scholarship_slabs_set_updated_at
before update on private.scholarship_slabs
for each row execute function private.set_updated_at();

create trigger admission_interests_set_updated_at
before update on private.admission_interests
for each row execute function private.set_updated_at();

-- -----------------------------------------------------------------------------
-- 8. RLS and grants: private records are service-role only
-- -----------------------------------------------------------------------------

alter table private.acst_applications enable row level security;
alter table private.acst_applicant_details enable row level security;
alter table private.acst_results enable row level security;
alter table private.scholarship_policies enable row level security;
alter table private.scholarship_slabs enable row level security;
alter table private.scholarship_awards enable row level security;
alter table private.admission_interests enable row level security;
alter table private.acst_result_access_challenges enable row level security;

revoke all privileges on all tables in schema private from anon, authenticated;
grant usage on schema private to service_role;
grant all privileges on all tables in schema private to service_role;

-- Trigger functions are not browser RPCs. Keep them unavailable to anon/authenticated.
revoke all on function private.validate_scholarship_policy_activation() from public, anon, authenticated;
revoke all on function private.require_admin_actor(uuid) from public, anon, authenticated;
revoke all on function private.require_staff_actor(uuid) from public, anon, authenticated;
revoke all on function private.guard_scholarship_policy_admin() from public, anon, authenticated;
revoke all on function private.guard_scholarship_slab_change() from public, anon, authenticated;
revoke all on function private.assign_acst_scholarship_award() from public, anon, authenticated;
revoke all on function private.guard_acst_result_staff_actor() from public, anon, authenticated;
revoke all on function private.prevent_published_acst_result_edits() from public, anon, authenticated;
revoke all on function private.require_acst_appeared_before_result() from public, anon, authenticated;
revoke all on function private.validate_enrollment_fee_summary() from public, anon, authenticated;

grant execute on function private.validate_scholarship_policy_activation() to service_role;
grant execute on function private.require_admin_actor(uuid) to service_role;
grant execute on function private.require_staff_actor(uuid) to service_role;
grant execute on function private.guard_scholarship_policy_admin() to service_role;
grant execute on function private.guard_scholarship_slab_change() to service_role;
grant execute on function private.assign_acst_scholarship_award() to service_role;
grant execute on function private.guard_acst_result_staff_actor() to service_role;
grant execute on function private.prevent_published_acst_result_edits() to service_role;
grant execute on function private.require_acst_appeared_before_result() to service_role;
grant execute on function private.validate_enrollment_fee_summary() to service_role;

commit;

-- AFTER RUNNING THIS MIGRATION:
-- 1. Do not re-run the original Phase 1 schema migration.
-- 2. No scholarship policy/slabs are seeded here because Y.K. Classes' official
--    score thresholds and discount percentages have not yet been supplied.
-- 3. Create an inactive policy for the current academic year, add its global
--    slabs (including a 0% minimum slab), then activate it as an admin.
-- 4. Backend routes must authenticate the caller and pass the caller's actual
--    profiles.id as created_by/updated_by/entered_by/published_by. Never trust
--    a user ID supplied only in a request body.
-- 5. Backend must validate admin role for policy/slab management and admin or
--    teacher role for ACST marks entry/publication. The database triggers also
--    verify these actor IDs against active profiles.
-- 6. Result OTPs must be generated and hashed by the backend; never store or
--    email a plaintext OTP in the database.
