-- Y.K. Classes — Admin admission control + batch-type management
-- Run AFTER the existing ACST and Razorpay migrations, including:
--   202611070001_acst_coupon_pricing.sql
--   202611070002_acst_razorpay_checkout.sql
-- This migration is additive. It does not delete or recreate existing tables.

begin;

-- One institute-wide switch controls whether the public Admission page is open.
-- The backend reads this table using its server-only Supabase secret key.
create table if not exists public.admission_settings (
  id smallint primary key default 1 check (id = 1),
  admissions_open boolean not null default false,
  closed_message text not null default 'Sorry, registrations for Admission are closed now.',
  annual_registration_open_month smallint not null default 11
    check (annual_registration_open_month between 1 and 12),
  annual_registration_open_day smallint not null default 1
    check (annual_registration_open_day between 1 and 31),
  annual_registration_close_month smallint not null default 3
    check (annual_registration_close_month between 1 and 12),
  annual_registration_close_day smallint not null default 15
    check (annual_registration_close_day between 1 and 31),
  updated_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint admission_settings_closed_message_length_check
    check (char_length(btrim(closed_message)) between 5 and 300),
  constraint admission_settings_open_calendar_date_check
    check (make_date(2000, annual_registration_open_month, annual_registration_open_day) is not null),
  constraint admission_settings_close_calendar_date_check
    check (make_date(2000, annual_registration_close_month, annual_registration_close_day) is not null)
);

insert into public.admission_settings (
  id,
  admissions_open,
  closed_message,
  annual_registration_open_month,
  annual_registration_open_day,
  annual_registration_close_month,
  annual_registration_close_day
)
values (
  1,
  false,
  'Sorry, registrations for Admission are closed now.',
  11,
  1,
  3,
  15
)
on conflict (id) do nothing;

-- Every course can have separate Regular and Evening records for each academic year.
-- Legacy batches can keep batch_type NULL until an admin creates the typed records.
alter table public.batches
  add column if not exists batch_type text,
  add column if not exists start_date_draft date,
  add column if not exists start_date_published_at timestamptz;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.batches'::regclass
      and conname = 'batches_batch_type_check'
  ) then
    alter table public.batches
      add constraint batches_batch_type_check
      check (batch_type is null or batch_type in ('regular', 'evening'));
  end if;
end;
$$;

create unique index if not exists batches_course_year_type_uidx
  on public.batches (course_id, academic_year_id, batch_type)
  where batch_type is not null;

comment on column public.batches.batch_type is
  'Admin-managed batch option for this course and academic year: regular or evening.';
comment on column public.batches.start_date_draft is
  'Teaching start date entered by admin but not yet published to the public website.';
comment on column public.batches.start_date_published_at is
  'Set only when admin publishes starts_on; the public website must not show starts_on until this timestamp is non-null.';

-- All settings and batch writes stay behind the trusted Node backend.
alter table public.admission_settings enable row level security;
revoke all on public.admission_settings from anon, authenticated;
grant all on public.admission_settings to service_role;
grant all on public.batches to service_role;

-- An ACST checkout intent cannot be inserted while the institute-wide switch is closed.
-- This protects the database even if a browser reaches an old or alternate API path.
create or replace function private.require_admissions_open_for_acst_checkout()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1
    from public.admission_settings s
    where s.id = 1
      and s.admissions_open = true
  ) then
    raise exception using
      errcode = 'P0001',
      message = 'Sorry, registrations for Admission are closed now.';
  end if;

  return new;
end;
$$;

revoke all on function private.require_admissions_open_for_acst_checkout()
  from public, anon, authenticated;
grant execute on function private.require_admissions_open_for_acst_checkout()
  to service_role;

drop trigger if exists acst_payment_orders_require_admissions_open
  on private.acst_payment_orders;
create trigger acst_payment_orders_require_admissions_open
before insert on private.acst_payment_orders
for each row execute function private.require_admissions_open_for_acst_checkout();

-- Reuse the existing updated_at helper from the initial schema.
drop trigger if exists admission_settings_set_updated_at on public.admission_settings;
create trigger admission_settings_set_updated_at
before update on public.admission_settings
for each row execute function private.set_updated_at();

commit;

-- Defaults after migration:
--   Admissions: CLOSED (safe until admin opens them)
--   Annual registration window: 1 November -> 15 March
--   Both batch types: created later by the admin portal for every active course
--   Teaching start dates: unpublished until admin explicitly publishes them.
