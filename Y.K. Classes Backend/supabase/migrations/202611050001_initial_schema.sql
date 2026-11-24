-- Y.K. Classes Student Management System
-- Phase 1: database foundation, roles, RLS, and core academic tables.
-- Run once in Supabase SQL Editor. Review before applying to a live database.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- ENUM TYPES
-- -----------------------------------------------------------------------------
do $$ begin
  create type public.app_role as enum ('admin', 'teacher', 'student');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.admission_status as enum ('pending_payment', 'enrolled', 'cancelled', 'expired', 'payment_failed');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.enrollment_status as enum ('active', 'completed', 'withdrawn');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.installment_status as enum ('pending', 'partially_paid', 'paid', 'waived');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.payment_status as enum ('created', 'authorized', 'captured', 'failed', 'refunded');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.payment_purpose as enum ('registration', 'installment');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.attendance_status as enum ('present', 'absent', 'late', 'leave');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.review_status as enum ('pending', 'approved', 'rejected');
exception when duplicate_object then null; end $$;

-- -----------------------------------------------------------------------------
-- ACADEMIC CATALOG
-- -----------------------------------------------------------------------------
create table if not exists public.classes (
  class_code text primary key,
  class_name text not null,
  sort_order smallint not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

insert into public.classes (class_code, class_name, sort_order)
values
  ('08', 'Class 8th', 8),
  ('09', 'Class 9th', 9),
  ('10', 'Class 10th', 10),
  ('11', 'Class 11th', 11),
  ('12', 'Class 12th', 12),
  ('DR', 'Dropper', 13)
on conflict (class_code) do update
set class_name = excluded.class_name,
    sort_order = excluded.sort_order;

create table if not exists public.courses (
  id uuid primary key default gen_random_uuid(),
  class_code text not null references public.classes(class_code),
  course_name text not null,
  category text not null check (category in ('foundation', 'boards', 'engineering', 'medical')),
  description text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (class_code, course_name)
);

insert into public.courses (class_code, course_name, category)
values
  ('08', 'Foundation', 'foundation'),
  ('09', 'Foundation', 'foundation'),
  ('10', 'Foundation + Boards', 'boards'),
  ('11', 'JEE Preparation', 'engineering'),
  ('11', 'NEET Preparation', 'medical'),
  ('12', 'JEE + Boards', 'engineering'),
  ('12', 'NEET + Boards', 'medical'),
  ('DR', 'JEE Preparation', 'engineering'),
  ('DR', 'NEET Preparation', 'medical')
on conflict (class_code, course_name) do update
set category = excluded.category;

create table if not exists public.academic_years (
  id uuid primary key default gen_random_uuid(),
  label text not null unique,
  starts_on date not null,
  ends_on date not null,
  is_current boolean not null default false,
  created_at timestamptz not null default now(),
  check (ends_on > starts_on)
);

create unique index if not exists academic_years_one_current_idx
  on public.academic_years (is_current) where is_current = true;

-- Fee plans are configured by the institute. No fee amounts are invented here.
create table if not exists public.fee_plans (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.courses(id),
  academic_year_id uuid not null references public.academic_years(id),
  registration_fee_paise bigint not null check (registration_fee_paise >= 0),
  tuition_fee_paise bigint not null check (tuition_fee_paise >= 0),
  currency text not null default 'INR' check (currency = 'INR'),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (course_id, academic_year_id)
);

create table if not exists public.fee_plan_installment_templates (
  id uuid primary key default gen_random_uuid(),
  fee_plan_id uuid not null references public.fee_plans(id) on delete cascade,
  installment_number smallint not null check (installment_number > 0),
  amount_paise bigint not null check (amount_paise > 0),
  days_after_enrollment integer not null default 0 check (days_after_enrollment >= 0),
  label text not null,
  unique (fee_plan_id, installment_number)
);

-- -----------------------------------------------------------------------------
-- AUTH PROFILES AND PEOPLE
-- -----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default '',
  role public.app_role not null default 'student',
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.teachers (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  employee_code text not null unique,
  subjects text[] not null default '{}',
  joined_on date,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.students (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  roll_number text not null unique,
  admission_year smallint not null check (admission_year between 2000 and 2100),
  class_code text not null references public.classes(class_code),
  school_name text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Sensitive student details are kept in a non-API schema. Read/write them via
-- trusted server code only; do not expose DOB or guardian contact through RLS.
create table if not exists private.student_private_details (
  student_id uuid primary key references public.students(user_id) on delete cascade,
  date_of_birth date not null,
  student_email text not null,
  student_phone text not null,
  guardian_name text,
  guardian_phone text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Lookup used later by the server-only roll-number + password login endpoint.
-- The browser must never query this table directly.
create table if not exists private.student_login_lookup (
  student_id uuid primary key references public.students(user_id) on delete cascade,
  roll_number text not null unique,
  auth_email text not null unique,
  created_at timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- ADMISSIONS, BATCHES, ENROLLMENTS, AND FEES
-- -----------------------------------------------------------------------------
create table if not exists public.admission_applications (
  id uuid primary key default gen_random_uuid(),
  applicant_name text not null,
  applicant_email text not null,
  applicant_phone text not null,
  date_of_birth date not null,
  guardian_name text,
  guardian_phone text not null,
  school_name text,
  class_code text not null references public.classes(class_code),
  course_id uuid not null references public.courses(id),
  fee_plan_id uuid not null references public.fee_plans(id),
  registration_fee_paise bigint not null check (registration_fee_paise >= 0),
  status public.admission_status not null default 'pending_payment',
  razorpay_order_id text unique,
  enrolled_student_id uuid unique references public.students(user_id),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.batches (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.courses(id),
  academic_year_id uuid not null references public.academic_years(id),
  teacher_id uuid references public.teachers(user_id),
  batch_name text not null,
  capacity integer check (capacity is null or capacity > 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (course_id, academic_year_id, batch_name)
);

create table if not exists public.enrollments (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.students(user_id),
  course_id uuid not null references public.courses(id),
  fee_plan_id uuid not null references public.fee_plans(id),
  batch_id uuid references public.batches(id),
  academic_year_id uuid not null references public.academic_years(id),
  admission_application_id uuid unique references public.admission_applications(id),
  status public.enrollment_status not null default 'active',
  enrolled_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A student may have only one active course/batch enrollment at a time.
create unique index if not exists enrollments_one_active_per_student_idx
  on public.enrollments (student_id) where status = 'active';

create table if not exists public.fee_installments (
  id uuid primary key default gen_random_uuid(),
  enrollment_id uuid not null references public.enrollments(id) on delete cascade,
  installment_number smallint not null check (installment_number > 0),
  label text not null,
  amount_paise bigint not null check (amount_paise > 0),
  amount_paid_paise bigint not null default 0 check (amount_paid_paise >= 0),
  due_date date not null,
  status public.installment_status not null default 'pending',
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (enrollment_id, installment_number),
  check (amount_paid_paise <= amount_paise)
);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  purpose public.payment_purpose not null,
  admission_application_id uuid references public.admission_applications(id),
  fee_installment_id uuid references public.fee_installments(id),
  gateway text not null default 'razorpay' check (gateway = 'razorpay'),
  gateway_order_id text not null unique,
  gateway_payment_id text unique,
  amount_paise bigint not null check (amount_paise > 0),
  currency text not null default 'INR' check (currency = 'INR'),
  status public.payment_status not null default 'created',
  signature_verified boolean not null default false,
  captured_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (purpose = 'registration' and admission_application_id is not null and fee_installment_id is null)
    or
    (purpose = 'installment' and admission_application_id is null and fee_installment_id is not null)
  )
);

-- -----------------------------------------------------------------------------
-- ATTENDANCE AND TIMETABLE
-- -----------------------------------------------------------------------------
create table if not exists public.attendance_sessions (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.batches(id),
  subject text not null,
  class_date date not null,
  starts_at time not null,
  ends_at time not null,
  topic text,
  marked_by uuid references public.teachers(user_id),
  created_at timestamptz not null default now(),
  check (ends_at > starts_at)
);

create table if not exists public.attendance_records (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.attendance_sessions(id) on delete cascade,
  student_id uuid not null references public.students(user_id),
  status public.attendance_status not null,
  marked_by uuid references public.profiles(id),
  marked_at timestamptz not null default now(),
  remarks text,
  unique (session_id, student_id)
);

create table if not exists public.timetable_entries (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.batches(id) on delete cascade,
  subject text not null,
  day_of_week smallint not null check (day_of_week between 0 and 6),
  starts_at time not null,
  ends_at time not null,
  room_label text,
  valid_from date,
  valid_until date,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (valid_until is null or valid_from is null or valid_until >= valid_from)
);

-- -----------------------------------------------------------------------------
-- STUDENT REVIEWS AND AUDIT LOG
-- -----------------------------------------------------------------------------
create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.students(user_id) on delete cascade,
  display_name text not null,
  course_label text not null,
  rating smallint not null check (rating between 1 and 5),
  review_text text not null check (char_length(trim(review_text)) between 10 and 1200),
  status public.review_status not null default 'pending',
  admin_note text,
  approved_by uuid references public.profiles(id),
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists private.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid,
  action text not null,
  entity_table text not null,
  entity_id text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- ROLL NUMBER COUNTER
-- Format: YK26-11-0043 (YK + admission year + class code + sequence)
-- Allocate from trusted backend only, after verified/captured registration fee.
-- -----------------------------------------------------------------------------
create table if not exists private.roll_number_counters (
  admission_year smallint not null,
  class_code text not null references public.classes(class_code),
  last_number integer not null default 0 check (last_number >= 0),
  primary key (admission_year, class_code)
);

create or replace function private.allocate_student_roll_number(
  p_admission_year smallint,
  p_class_code text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sequence integer;
begin
  insert into private.roll_number_counters (admission_year, class_code, last_number)
  values (p_admission_year, p_class_code, 1)
  on conflict (admission_year, class_code)
  do update set last_number = private.roll_number_counters.last_number + 1
  returning last_number into v_sequence;

  return 'YK'
    || right(p_admission_year::text, 2)
    || '-'
    || p_class_code
    || '-'
    || lpad(v_sequence::text, 4, '0');
end;
$$;

revoke all on function private.allocate_student_roll_number(smallint, text) from public, anon, authenticated;
grant execute on function private.allocate_student_roll_number(smallint, text) to service_role;

-- -----------------------------------------------------------------------------
-- AUTH PROFILE TRIGGER AND SECURITY HELPERS
-- -----------------------------------------------------------------------------
create or replace function private.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Never accept a role from user-supplied auth metadata.
  insert into public.profiles (id, full_name, role)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    'student'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke all on function private.handle_new_auth_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile
after insert on auth.users
for each row execute function private.handle_new_auth_user();

create or replace function private.current_app_role()
returns public.app_role
language sql
stable
security definer
set search_path = ''
as $$
  select p.role from public.profiles p where p.id = (select auth.uid()) limit 1;
$$;

create or replace function private.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select private.current_app_role()) = 'admin'::public.app_role, false);
$$;

create or replace function private.is_teacher_for_batch(p_batch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.batches b
    where b.id = p_batch_id and b.teacher_id = (select auth.uid())
  );
$$;

create or replace function private.is_student_in_batch(p_batch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.enrollments e
    where e.batch_id = p_batch_id
      and e.student_id = (select auth.uid())
      and e.status = 'active'
  );
$$;

create or replace function private.is_teacher_for_student(p_student_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.enrollments e
    join public.batches b on b.id = e.batch_id
    where e.student_id = p_student_id
      and e.status = 'active'
      and b.teacher_id = (select auth.uid())
  );
$$;

create or replace function private.is_student_payment_owner(
  p_admission_application_id uuid,
  p_fee_installment_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    (
      p_admission_application_id is not null
      and exists (
        select 1 from public.admission_applications a
        where a.id = p_admission_application_id
          and a.enrolled_student_id = (select auth.uid())
      )
    )
    or
    (
      p_fee_installment_id is not null
      and exists (
        select 1
        from public.fee_installments fi
        join public.enrollments e on e.id = fi.enrollment_id
        where fi.id = p_fee_installment_id
          and e.student_id = (select auth.uid())
      )
    );
$$;

create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

revoke all on function private.current_app_role() from public, anon;
revoke all on function private.is_admin() from public, anon;
revoke all on function private.is_teacher_for_batch(uuid) from public, anon;
revoke all on function private.is_student_in_batch(uuid) from public, anon;
revoke all on function private.is_teacher_for_student(uuid) from public, anon;
revoke all on function private.is_student_payment_owner(uuid, uuid) from public, anon;
grant execute on function private.current_app_role() to authenticated;
grant execute on function private.is_admin() to authenticated;
grant execute on function private.is_teacher_for_batch(uuid) to authenticated;
grant execute on function private.is_student_in_batch(uuid) to authenticated;
grant execute on function private.is_teacher_for_student(uuid) to authenticated;
grant execute on function private.is_student_payment_owner(uuid, uuid) to authenticated;

-- Updated-at triggers.
do $$
declare t text;
begin
  foreach t in array array['profiles','teachers','students','admission_applications','batches','enrollments','fee_installments','payments','timetable_entries','reviews'] loop
    execute format('drop trigger if exists set_updated_at on public.%I', t);
    execute format('create trigger set_updated_at before update on public.%I for each row execute function private.set_updated_at()', t);
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- ROW LEVEL SECURITY
-- -----------------------------------------------------------------------------
alter table public.classes enable row level security;
alter table public.courses enable row level security;
alter table public.academic_years enable row level security;
alter table public.fee_plans enable row level security;
alter table public.fee_plan_installment_templates enable row level security;
alter table public.profiles enable row level security;
alter table public.teachers enable row level security;
alter table public.students enable row level security;
alter table public.admission_applications enable row level security;
alter table public.batches enable row level security;
alter table public.enrollments enable row level security;
alter table public.fee_installments enable row level security;
alter table public.payments enable row level security;
alter table public.attendance_sessions enable row level security;
alter table public.attendance_records enable row level security;
alter table public.timetable_entries enable row level security;
alter table public.reviews enable row level security;
alter table private.student_private_details enable row level security;
alter table private.student_login_lookup enable row level security;
alter table private.roll_number_counters enable row level security;
alter table private.audit_logs enable row level security;

-- Remove broad default grants, then add only intended client permissions.
revoke all on all tables in schema public from anon, authenticated;
revoke all on all tables in schema private from anon, authenticated;

grant select on public.classes, public.courses, public.academic_years,
  public.fee_plans, public.fee_plan_installment_templates to anon, authenticated;
grant select on public.profiles, public.teachers, public.students, public.batches,
  public.enrollments, public.fee_installments, public.payments,
  public.attendance_sessions, public.attendance_records,
  public.timetable_entries, public.reviews to authenticated;
grant update (full_name) on public.profiles to authenticated;
grant insert (student_id, display_name, course_label, rating, review_text) on public.reviews to authenticated;
grant update (review_text, rating) on public.reviews to authenticated;
grant update (status, admin_note, approved_by, approved_at) on public.reviews to authenticated;
grant select on public.reviews to anon;

-- Public course/fee catalogue.
create policy classes_read_active on public.classes
for select to anon, authenticated using (is_active);
create policy courses_read_active on public.courses
for select to anon, authenticated using (is_active);
create policy academic_years_read_current on public.academic_years
for select to anon, authenticated using (is_current);
create policy fee_plans_read_active on public.fee_plans
for select to anon, authenticated using (is_active);
create policy installment_templates_read_active on public.fee_plan_installment_templates
for select to anon, authenticated using (
  exists (select 1 from public.fee_plans fp where fp.id = fee_plan_id and fp.is_active)
);

-- User profile: self read/update only; role/status cannot be changed by the browser.
create policy profiles_read_self_or_admin on public.profiles
for select to authenticated
using (id = (select auth.uid()) or (select private.is_admin()));
create policy profiles_update_self_or_admin on public.profiles
for update to authenticated
using (id = (select auth.uid()) or (select private.is_admin()))
with check (id = (select auth.uid()) or (select private.is_admin()));

create policy teachers_read_self_or_admin on public.teachers
for select to authenticated
using (user_id = (select auth.uid()) or (select private.is_admin()));

create policy students_read_self_admin_or_assigned_teacher on public.students
for select to authenticated
using (
  user_id = (select auth.uid())
  or (select private.is_admin())
  or (select private.is_teacher_for_student(user_id))
);

-- Admissions and private student data are intentionally service-role only.
-- No anon/authenticated grants or policies are provided for these records.

create policy batches_read_relevant on public.batches
for select to authenticated
using (
  (select private.is_admin())
  or teacher_id = (select auth.uid())
  or (select private.is_student_in_batch(id))
);

create policy enrollments_read_relevant on public.enrollments
for select to authenticated
using (
  student_id = (select auth.uid())
  or (select private.is_admin())
  or (batch_id is not null and (select private.is_teacher_for_batch(batch_id)))
);

create policy fee_installments_read_owner_or_admin on public.fee_installments
for select to authenticated
using (
  (select private.is_admin())
  or exists (
    select 1 from public.enrollments e
    where e.id = enrollment_id and e.student_id = (select auth.uid())
  )
);

create policy payments_read_owner_or_admin on public.payments
for select to authenticated
using (
  (select private.is_admin())
  or (select private.is_student_payment_owner(admission_application_id, fee_installment_id))
);

create policy attendance_sessions_read_relevant on public.attendance_sessions
for select to authenticated
using (
  (select private.is_admin())
  or (select private.is_teacher_for_batch(batch_id))
  or (select private.is_student_in_batch(batch_id))
);
create policy attendance_sessions_teacher_insert on public.attendance_sessions
for insert to authenticated
with check (
  marked_by = (select auth.uid())
  and ((select private.is_admin()) or (select private.is_teacher_for_batch(batch_id)))
);
create policy attendance_sessions_teacher_update on public.attendance_sessions
for update to authenticated
using ((select private.is_admin()) or (select private.is_teacher_for_batch(batch_id)))
with check ((select private.is_admin()) or (select private.is_teacher_for_batch(batch_id)));

grant insert, update on public.attendance_sessions to authenticated;

create policy attendance_records_read_relevant on public.attendance_records
for select to authenticated
using (
  student_id = (select auth.uid())
  or (select private.is_admin())
  or exists (
    select 1 from public.attendance_sessions s
    where s.id = session_id and (select private.is_teacher_for_batch(s.batch_id))
  )
);
create policy attendance_records_teacher_insert on public.attendance_records
for insert to authenticated
with check (
  marked_by = (select auth.uid())
  and exists (
    select 1
    from public.attendance_sessions s
    join public.enrollments e on e.batch_id = s.batch_id
    where s.id = session_id
      and e.student_id = attendance_records.student_id
      and e.status = 'active'
      and ((select private.is_admin()) or (select private.is_teacher_for_batch(s.batch_id)))
  )
);
create policy attendance_records_teacher_update on public.attendance_records
for update to authenticated
using (
  (select private.is_admin())
  or exists (
    select 1 from public.attendance_sessions s
    where s.id = session_id and (select private.is_teacher_for_batch(s.batch_id))
  )
)
with check (
  (select private.is_admin())
  or exists (
    select 1
    from public.attendance_sessions s
    join public.enrollments e on e.batch_id = s.batch_id
    where s.id = session_id
      and e.student_id = attendance_records.student_id
      and e.status = 'active'
      and (select private.is_teacher_for_batch(s.batch_id))
  )
);
grant insert, update on public.attendance_records to authenticated;

create policy timetable_read_relevant on public.timetable_entries
for select to authenticated
using (
  (select private.is_admin())
  or (select private.is_teacher_for_batch(batch_id))
  or (select private.is_student_in_batch(batch_id))
);
create policy timetable_admin_or_teacher_insert on public.timetable_entries
for insert to authenticated
with check ((select private.is_admin()) or (select private.is_teacher_for_batch(batch_id)));
create policy timetable_admin_or_teacher_update on public.timetable_entries
for update to authenticated
using ((select private.is_admin()) or (select private.is_teacher_for_batch(batch_id)))
with check ((select private.is_admin()) or (select private.is_teacher_for_batch(batch_id)));
grant insert, update on public.timetable_entries to authenticated;

create policy reviews_public_read_approved on public.reviews
for select to anon using (status = 'approved');
create policy reviews_read_approved_or_own on public.reviews
for select to authenticated using (status = 'approved' or student_id = (select auth.uid()) or (select private.is_admin()));
create policy reviews_student_insert_pending on public.reviews
for insert to authenticated
with check (student_id = (select auth.uid()) and status = 'pending');
create policy reviews_student_update_own_pending on public.reviews
for update to authenticated
using (student_id = (select auth.uid()) and status = 'pending')
with check (student_id = (select auth.uid()) and status = 'pending');
create policy reviews_admin_update on public.reviews
for update to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

-- Private schema: service_role only. No browser grants.
revoke all on all tables in schema private from anon, authenticated;
grant all on all tables in schema private to service_role;
grant all on all tables in schema public to service_role;

-- Indexes for common dashboard queries.
create index if not exists students_class_code_idx on public.students(class_code);
create index if not exists enrollments_course_id_idx on public.enrollments(course_id);
create index if not exists enrollments_batch_id_idx on public.enrollments(batch_id);
create index if not exists fee_installments_due_date_idx on public.fee_installments(due_date);
create index if not exists attendance_sessions_batch_date_idx on public.attendance_sessions(batch_id, class_date desc);
create index if not exists attendance_records_student_idx on public.attendance_records(student_id, marked_at desc);
create index if not exists timetable_batch_day_idx on public.timetable_entries(batch_id, day_of_week, starts_at);
create index if not exists reviews_status_created_idx on public.reviews(status, created_at desc);
create index if not exists admissions_status_created_idx on public.admission_applications(status, created_at desc);

-- Important: this migration creates the schema only. Do not insert real student
-- data or configure live admission fees until the institute verifies fee amounts,
-- batches, academic year, privacy notice, and payment/refund rules.
