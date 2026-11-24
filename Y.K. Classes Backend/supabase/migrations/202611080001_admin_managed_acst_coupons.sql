-- Y.K. Classes — Admin-managed ACST coupons
-- Run after 202611070003_admin_admission_control.sql.
-- Keeps the existing YKCLASSES coupon active at ₹100 off.
-- Coupon discounts apply only to the ACST registration fee, never tuition fees.

begin;

create table if not exists private.acst_coupons (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  discount_type text not null
    check (discount_type in ('fixed', 'percentage')),
  discount_value numeric(10,2) not null check (discount_value > 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint acst_coupons_code_format_check
    check (code = upper(btrim(code)) and code ~ '^[A-Z0-9_-]{3,30}$'),
  constraint acst_coupons_percentage_limit_check
    check (discount_type <> 'percentage' or discount_value <= 100)
);

comment on table private.acst_coupons is
  'Admin-managed ACST registration-fee coupons. Never applies to tuition fees or scholarships.';
comment on column private.acst_coupons.discount_type is
  'fixed means discount_value is in INR; percentage means discount_value is a percentage of the ACST registration fee.';
comment on column private.acst_coupons.discount_value is
  'Admin-configured coupon discount in INR for fixed coupons, or percentage for percentage coupons.';

-- Preserve the existing coupon and its current public-facing behaviour.
insert into private.acst_coupons (code, discount_type, discount_value, is_active)
values ('YKCLASSES', 'fixed', 100.00, true)
on conflict (code) do nothing;

-- Coupon data is private and is accessed only by the trusted backend.
revoke all on table private.acst_coupons from public, anon, authenticated;
grant select, insert, update, delete on table private.acst_coupons to service_role;
grant usage on schema private to service_role;

drop trigger if exists acst_coupons_set_updated_at on private.acst_coupons;
create trigger acst_coupons_set_updated_at
before update on private.acst_coupons
for each row execute function private.set_updated_at();

-- Replace the old constraints that allowed only the hardcoded YKCLASSES offer.
alter table private.acst_applications
  drop constraint if exists acst_applications_coupon_pricing_check;

alter table private.acst_applications
  add constraint acst_applications_coupon_pricing_check
  check (
    registration_fee_paise >= 0
    and coupon_discount_paise >= 0
    and (
      (coupon_code is null and coupon_discount_paise = 0)
      or coupon_code is not null
    )
  );

alter table private.acst_payment_orders
  drop constraint if exists acst_payment_orders_coupon_pricing_check;

alter table private.acst_payment_orders
  add constraint acst_payment_orders_coupon_pricing_check
  check (
    registration_fee_paise > 0
    and coupon_discount_paise >= 0
    and (
      (coupon_code is null and coupon_discount_paise = 0)
      or coupon_code is not null
    )
  );

-- The database independently validates the coupon and calculates the amount.
-- The browser/backend cannot choose the payable amount by sending a custom value.
create or replace function public.api_create_acst_payment_intent(
  p_razorpay_order_id text,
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
  payment_intent_id uuid,
  razorpay_order_id text,
  registration_fee_paise bigint,
  coupon_code text,
  coupon_discount_paise bigint,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order_id text := btrim(coalesce(p_razorpay_order_id, ''));
  v_full_name text := btrim(coalesce(p_full_name, ''));
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_phone text := btrim(coalesce(p_phone, ''));
  v_guardian_name text := nullif(btrim(coalesce(p_guardian_name, '')), '');
  v_guardian_phone text := btrim(coalesce(p_guardian_phone, ''));
  v_school_name text := nullif(btrim(coalesce(p_school_name, '')), '');
  v_coupon_code text := nullif(upper(btrim(coalesce(p_coupon_code, ''))), '');
  v_base_fee_paise bigint := 20000;
  v_fee_paise bigint := 20000;
  v_discount_paise bigint := 0;
  v_discount_type text;
  v_discount_value numeric(10,2);
  v_payment_intent_id uuid;
  v_expires_at timestamptz;
  v_now timestamptz := now();
begin
  if v_order_id = '' or char_length(v_order_id) > 64 or v_order_id !~ '^order_[A-Za-z0-9]+$' then
    raise exception using errcode = 'P0001', message = 'A valid Razorpay order is required.';
  end if;

  if p_batch_id is null then
    raise exception using errcode = 'P0001', message = 'Please select an ACST batch.';
  end if;

  if char_length(v_full_name) < 2 or char_length(v_full_name) > 120 then
    raise exception using errcode = 'P0001', message = 'Enter a valid student name.';
  end if;

  if p_date_of_birth is null
     or p_date_of_birth < date '1900-01-01'
     or p_date_of_birth > current_date then
    raise exception using errcode = 'P0001', message = 'Enter a valid date of birth.';
  end if;

  if char_length(v_email) > 254
     or v_email !~* '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+$' then
    raise exception using errcode = 'P0001', message = 'Enter a valid email address.';
  end if;

  if v_phone !~ '^[0-9+() .-]{7,20}$' then
    raise exception using errcode = 'P0001', message = 'Enter a valid student phone number.';
  end if;

  if v_guardian_phone !~ '^[0-9+() .-]{7,20}$' then
    raise exception using errcode = 'P0001', message = 'Enter a valid guardian phone number.';
  end if;

  if v_guardian_name is not null and char_length(v_guardian_name) > 120 then
    raise exception using errcode = 'P0001', message = 'Guardian name is too long.';
  end if;

  if v_school_name is not null and char_length(v_school_name) > 160 then
    raise exception using errcode = 'P0001', message = 'School name is too long.';
  end if;

  if v_coupon_code is not null then
    select c.discount_type, c.discount_value
      into v_discount_type, v_discount_value
    from private.acst_coupons c
    where c.code = v_coupon_code
      and c.is_active = true;

    if not found then
      raise exception using errcode = 'P0001', message = 'This coupon code is invalid or inactive. Please check and try again.';
    end if;

    if v_discount_type = 'fixed' then
      v_discount_paise := round(v_discount_value * 100)::bigint;
    else
      v_discount_paise := round(v_base_fee_paise * v_discount_value / 100)::bigint;
    end if;

    -- Razorpay checkout requires a positive payable amount. A coupon cannot
    -- reduce this registration fee to zero or below.
    if v_discount_paise >= v_base_fee_paise then
      raise exception using errcode = 'P0001', message = 'This coupon discount is greater than the payable registration fee.';
    end if;

    v_fee_paise := v_base_fee_paise - v_discount_paise;
  end if;

  -- Registration dates are independent of teaching start/end dates. The batch
  -- may keep starts_on NULL until the institute confirms it.
  if not exists (
    select 1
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
      and v_now <= b.registration_closes_at
  ) then
    raise exception using errcode = 'P0001', message = 'This ACST batch is not currently accepting registrations.';
  end if;

  insert into private.acst_payment_orders (
    razorpay_order_id,
    target_batch_id,
    full_name,
    date_of_birth,
    email,
    phone,
    guardian_name,
    guardian_phone,
    school_name,
    coupon_code,
    registration_fee_paise,
    coupon_discount_paise
  ) values (
    v_order_id,
    p_batch_id,
    v_full_name,
    p_date_of_birth,
    v_email,
    v_phone,
    v_guardian_name,
    v_guardian_phone,
    v_school_name,
    v_coupon_code,
    v_fee_paise,
    v_discount_paise
  )
  returning id, private.acst_payment_orders.expires_at
    into v_payment_intent_id, v_expires_at;

  return query
  select v_payment_intent_id, v_order_id, v_fee_paise, v_coupon_code, v_discount_paise, v_expires_at;
end;
$$;

revoke all on function public.api_create_acst_payment_intent(
  text, uuid, text, date, text, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.api_create_acst_payment_intent(
  text, uuid, text, date, text, text, text, text, text, text
) to service_role;

commit;

-- After this migration:
--   * YKCLASSES remains active at ₹100 off.
--   * New coupons can be stored with fixed or percentage discounts.
--   * Only active coupons are accepted by the database payment-intent function.
--   * The current registration base fee remains ₹200 until course-wise fees are
--     introduced in a later ACST pricing migration.
