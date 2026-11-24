-- Y.K. Classes — ACST registration coupon pricing
-- Additive migration. Run after 202611060004_flexible_batch_dates.sql.
-- The backend validates the coupon and this database function independently
-- records the authoritative price snapshot with the ACST application.

begin;

alter table private.acst_applications
  add column if not exists registration_fee_paise bigint not null default 20000,
  add column if not exists coupon_code text,
  add column if not exists coupon_discount_paise bigint not null default 0;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'private.acst_applications'::regclass
      and conname = 'acst_applications_coupon_pricing_check'
  ) then
    alter table private.acst_applications
      add constraint acst_applications_coupon_pricing_check
      check (
        (coupon_code is null
          and coupon_discount_paise = 0
          and registration_fee_paise = 20000)
        or
        (coupon_code = 'YKCLASSES'
          and coupon_discount_paise = 10000
          and registration_fee_paise = 10000)
      );
  end if;
end;
$$;

comment on column private.acst_applications.registration_fee_paise is
  'Server-verified ACST registration fee snapshot in paise: ₹200 without coupon, ₹100 with YKCLASSES.';
comment on column private.acst_applications.coupon_code is
  'Normalized coupon code accepted by the trusted backend; NULL when no coupon was applied.';
comment on column private.acst_applications.coupon_discount_paise is
  'Server-verified ACST coupon discount snapshot in paise.';

-- A wrapper makes ACST application creation and coupon-price recording one
-- database transaction. The browser never supplies the amount to be charged.
create or replace function public.api_create_acst_application_for_batch_with_coupon(
  p_batch_id uuid,
  p_full_name text,
  p_date_of_birth date,
  p_email text,
  p_phone text,
  p_guardian_name text,
  p_guardian_phone text,
  p_school_name text,
  p_coupon_code text
)
returns table (
  application_id uuid,
  application_number text,
  created_at timestamptz,
  registration_fee_paise bigint,
  coupon_code text,
  coupon_discount_paise bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_application_id uuid;
  v_application_number text;
  v_created_at timestamptz;
  v_coupon_code text;
  v_discount_paise bigint := 0;
  v_registration_fee_paise bigint := 20000;
begin
  v_coupon_code := nullif(upper(btrim(coalesce(p_coupon_code, ''))), '');

  if v_coupon_code is not null then
    if v_coupon_code <> 'YKCLASSES' then
      raise exception using
        errcode = 'P0001',
        message = 'This coupon code is invalid. Please check and try again.';
    end if;

    v_discount_paise := 10000;
    v_registration_fee_paise := 10000;
  end if;

  select
    created.application_id,
    created.application_number,
    created.created_at
  into
    v_application_id,
    v_application_number,
    v_created_at
  from public.api_create_acst_application_for_batch(
    p_batch_id,
    p_full_name,
    p_date_of_birth,
    p_email,
    p_phone,
    p_guardian_name,
    p_guardian_phone,
    p_school_name
  ) as created;

  if v_application_id is null then
    raise exception 'ACST application could not be created.';
  end if;

  update private.acst_applications
  set
    registration_fee_paise = v_registration_fee_paise,
    coupon_code = v_coupon_code,
    coupon_discount_paise = v_discount_paise,
    updated_at = now()
  where id = v_application_id;

  if not found then
    raise exception 'ACST application pricing could not be saved.';
  end if;

  return query
  select
    v_application_id,
    v_application_number,
    v_created_at,
    v_registration_fee_paise,
    v_coupon_code,
    v_discount_paise;
end;
$$;

revoke all on function public.api_create_acst_application_for_batch_with_coupon(
  uuid, text, date, text, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.api_create_acst_application_for_batch_with_coupon(
  uuid, text, date, text, text, text, text, text, text
) to service_role;

commit;

-- Run this migration once in Supabase SQL Editor.
-- This records the verified fee snapshot only. Payment processing and payment
-- confirmation remain a separate integration step.
