-- Y.K. Classes — ACST Razorpay checkout and paid-only registration
-- Run after 202611070001_acst_coupon_pricing.sql.
-- This migration stores pending checkout intents separately. An ACST application
-- is created only inside api_complete_acst_paid_registration after the trusted
-- backend verifies a captured Razorpay payment.

begin;

create table if not exists private.acst_payment_orders (
  id uuid primary key default gen_random_uuid(),
  razorpay_order_id text not null unique,
  target_batch_id uuid not null references public.batches(id) on delete restrict,
  full_name text not null,
  date_of_birth date not null,
  email text not null,
  phone text not null,
  guardian_name text,
  guardian_phone text not null,
  school_name text,
  coupon_code text,
  registration_fee_paise bigint not null,
  coupon_discount_paise bigint not null default 0,
  status text not null default 'created'
    check (status in ('created', 'paid', 'expired')),
  razorpay_payment_id text unique,
  payment_created_at timestamptz,
  application_id uuid unique
    references private.acst_applications(id) on delete restrict,
  expires_at timestamptz not null default (now() + interval '30 minutes'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint acst_payment_orders_coupon_pricing_check check (
    (coupon_code is null
      and coupon_discount_paise = 0
      and registration_fee_paise = 20000)
    or
    (coupon_code = 'YKCLASSES'
      and coupon_discount_paise = 10000
      and registration_fee_paise = 10000)
  ),
  constraint acst_payment_orders_paid_state_check check (
    (status <> 'paid'
      and razorpay_payment_id is null
      and application_id is null
      and completed_at is null)
    or
    (status = 'paid'
      and razorpay_payment_id is not null
      and application_id is not null
      and completed_at is not null)
  )
);

create index if not exists acst_payment_orders_batch_created_idx
  on private.acst_payment_orders (target_batch_id, created_at desc);

create index if not exists acst_payment_orders_status_expiry_idx
  on private.acst_payment_orders (status, expires_at);

comment on table private.acst_payment_orders is
  'Private pending ACST checkout intents. Contains applicant details until payment is verified; never expose through the public API.';
comment on column private.acst_payment_orders.registration_fee_paise is
  'Server-calculated amount to collect: 20000 paise without coupon or 10000 paise with YKCLASSES.';
comment on column private.acst_payment_orders.application_id is
  'Set only after the backend verifies the associated Razorpay payment is captured and paid.';

revoke all on table private.acst_payment_orders from public, anon, authenticated;
grant select, insert, update on table private.acst_payment_orders to service_role;
grant usage on schema private to service_role;

-- Called by the trusted Node backend after it creates a Razorpay order.
-- Recalculates the coupon and checks that the selected batch is currently open.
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
  v_fee_paise bigint := 20000;
  v_discount_paise bigint := 0;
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
    if v_coupon_code <> 'YKCLASSES' then
      raise exception using errcode = 'P0001', message = 'This coupon code is invalid. Please check and try again.';
    end if;
    v_fee_paise := 10000;
    v_discount_paise := 10000;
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

-- Retrieve the provider order ID from the server-owned payment intent.
-- The browser must never be the source of the order ID used to verify the HMAC.
create or replace function public.api_get_acst_payment_order_for_verification(
  p_payment_intent_id uuid
)
returns table (
  payment_intent_id uuid,
  razorpay_order_id text,
  registration_fee_paise bigint,
  status text
)
language sql
security definer
set search_path = ''
as $$
  select
    po.id,
    po.razorpay_order_id,
    po.registration_fee_paise,
    po.status
  from private.acst_payment_orders po
  where po.id = p_payment_intent_id;
$$;

revoke all on function public.api_get_acst_payment_order_for_verification(uuid)
  from public, anon, authenticated;
grant execute on function public.api_get_acst_payment_order_for_verification(uuid)
  to service_role;

-- Called only after the server verifies Razorpay's checkout signature and
-- independently fetches a captured payment plus its paid order.
-- Application creation and payment-intent completion occur in one transaction.
create or replace function public.api_complete_acst_paid_registration(
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_payment_amount_paise bigint,
  p_payment_created_at timestamptz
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
  v_intent private.acst_payment_orders%rowtype;
  v_academic_year_id uuid;
  v_course_id uuid;
  v_class_code text;
  v_application_id uuid;
  v_application_number text;
  v_application_created_at timestamptz;
  v_now timestamptz := now();
begin
  if nullif(btrim(coalesce(p_razorpay_order_id, '')), '') is null
     or nullif(btrim(coalesce(p_razorpay_payment_id, '')), '') is null then
    raise exception using errcode = 'P0001', message = 'Payment identifiers are required.';
  end if;

  select *
    into v_intent
  from private.acst_payment_orders po
  where po.razorpay_order_id = btrim(p_razorpay_order_id)
  for update;

  if not found then
    raise exception using errcode = 'P0001', message = 'This payment order was not found.';
  end if;

  -- Safe retry: callback and webhook may both report the same captured payment.
  if v_intent.status = 'paid' then
    if v_intent.razorpay_payment_id <> btrim(p_razorpay_payment_id)
       or v_intent.application_id is null then
      raise exception using errcode = 'P0001', message = 'This order has already been completed with a different payment.';
    end if;

    select aa.application_number, aa.created_at
      into v_application_number, v_application_created_at
    from private.acst_applications aa
    where aa.id = v_intent.application_id;

    return query
    select
      v_intent.application_id,
      v_application_number,
      v_application_created_at,
      v_intent.registration_fee_paise,
      v_intent.coupon_code,
      v_intent.coupon_discount_paise;
    return;
  end if;

  if v_intent.status <> 'created' then
    raise exception using errcode = 'P0001', message = 'This payment order is no longer active.';
  end if;

  if p_payment_amount_paise is distinct from v_intent.registration_fee_paise then
    raise exception using errcode = 'P0001', message = 'The captured payment amount does not match the ACST fee.';
  end if;

  -- Razorpay payment timestamps are second-precision while PostgreSQL stores
  -- microseconds. Allow a small clock/precision margin on the lower bound.
  -- Do not reject a captured payment solely because the browser checkout was
  -- left open longer than the intent's display/cleanup expiry.
  if p_payment_created_at is null
     or p_payment_created_at < (v_intent.created_at - interval '2 minutes')
     or p_payment_created_at > (v_now + interval '5 minutes') then
    raise exception using errcode = 'P0001', message = 'The payment timestamp is invalid. Please contact Y.K. Classes.';
  end if;

  if v_intent.full_name is null
     or char_length(v_intent.full_name) < 2
     or v_intent.date_of_birth is null
     or v_intent.date_of_birth > current_date
     or v_intent.email !~* '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+$'
     or v_intent.phone !~ '^[0-9+() .-]{7,20}$'
     or v_intent.guardian_phone !~ '^[0-9+() .-]{7,20}$' then
    raise exception using errcode = 'P0001', message = 'The saved student details are invalid. Please contact Y.K. Classes.';
  end if;

  -- The payment intent must have been created during the batch's official
  -- registration window. Payment may finish shortly after the window closes,
  -- within the intent expiry period, without losing the student's application.
  select b.academic_year_id, b.course_id, c.class_code
    into v_academic_year_id, v_course_id, v_class_code
  from public.batches b
  join public.courses c on c.id = b.course_id
  join public.classes cl on cl.class_code = c.class_code
  where b.id = v_intent.target_batch_id
    and b.is_active = true
    and c.is_active = true
    and cl.is_active = true
    and b.registration_opens_at is not null
    and b.registration_closes_at is not null
    and v_intent.created_at >= b.registration_opens_at
    and v_intent.created_at <= b.registration_closes_at;

  if v_academic_year_id is null then
    raise exception using errcode = 'P0001', message = 'The selected batch is no longer available. Please contact Y.K. Classes.';
  end if;

  insert into private.acst_applications as aa (
    academic_year_id,
    class_code,
    course_id,
    target_batch_id,
    application_source,
    test_status,
    registration_fee_paise,
    coupon_code,
    coupon_discount_paise
  ) values (
    v_academic_year_id,
    v_class_code,
    v_course_id,
    v_intent.target_batch_id,
    'website',
    'registered',
    v_intent.registration_fee_paise,
    v_intent.coupon_code,
    v_intent.coupon_discount_paise
  )
  returning aa.id, aa.application_number, aa.created_at
    into v_application_id, v_application_number, v_application_created_at;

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
    v_intent.full_name,
    v_intent.date_of_birth,
    v_intent.email,
    v_intent.phone,
    v_intent.guardian_name,
    v_intent.guardian_phone,
    v_intent.school_name
  );

  update private.acst_payment_orders
  set
    status = 'paid',
    razorpay_payment_id = btrim(p_razorpay_payment_id),
    payment_created_at = p_payment_created_at,
    application_id = v_application_id,
    updated_at = v_now,
    completed_at = v_now
  where id = v_intent.id;

  return query
  select
    v_application_id,
    v_application_number,
    v_application_created_at,
    v_intent.registration_fee_paise,
    v_intent.coupon_code,
    v_intent.coupon_discount_paise;
end;
$$;

revoke all on function public.api_complete_acst_paid_registration(
  text, text, bigint, timestamptz
) from public, anon, authenticated;
grant execute on function public.api_complete_acst_paid_registration(
  text, text, bigint, timestamptz
) to service_role;

commit;

-- After this migration, the backend must create a Razorpay order first. It must
-- call api_create_acst_payment_intent before opening Checkout and call
-- api_complete_acst_paid_registration only after signature + captured status
-- verification. Never expose the Supabase service key or Razorpay secret.
