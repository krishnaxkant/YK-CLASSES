-- Y.K. Classes — secure RPCs for Admin-managed ACST coupons.
-- The private table stays private; only the trusted backend service role can call these RPCs.

begin;

create or replace function public.admin_list_acst_coupons()
returns table (
  id uuid,
  code text,
  discount_type text,
  discount_value numeric,
  is_active boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language sql
security definer
set search_path = ''
as $$
  select c.id, c.code, c.discount_type, c.discount_value,
         c.is_active, c.created_at, c.updated_at
  from private.acst_coupons c
  order by c.created_at desc, c.code asc;
$$;

create or replace function public.admin_save_acst_coupon(
  p_id uuid,
  p_code text,
  p_discount_type text,
  p_discount_value numeric,
  p_is_active boolean
)
returns table (
  id uuid,
  code text,
  discount_type text,
  discount_value numeric,
  is_active boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
begin
  if v_code !~ '^[A-Z0-9_-]{3,30}$' then
    raise exception using errcode = 'P0001', message = 'Coupon code must be 3–30 characters using letters, numbers, _ or -.';
  end if;
  if p_discount_type not in ('fixed', 'percentage') then
    raise exception using errcode = 'P0001', message = 'Choose fixed amount or percentage discount.';
  end if;
  if p_discount_value is null or p_discount_value <= 0 then
    raise exception using errcode = 'P0001', message = 'Discount value must be greater than zero.';
  end if;
  if p_discount_type = 'percentage' and p_discount_value > 100 then
    raise exception using errcode = 'P0001', message = 'Percentage discount cannot exceed 100%.';
  end if;
  if p_discount_type = 'fixed' and round(p_discount_value, 2) <> p_discount_value then
    raise exception using errcode = 'P0001', message = 'Fixed discount can have at most two decimal places.';
  end if;

  if p_id is null then
    return query
      insert into private.acst_coupons as c (code, discount_type, discount_value, is_active)
      values (v_code, p_discount_type, p_discount_value, coalesce(p_is_active, true))
      returning c.id, c.code, c.discount_type, c.discount_value, c.is_active, c.created_at, c.updated_at;
  else
    return query
      update private.acst_coupons as c
      set code = v_code,
          discount_type = p_discount_type,
          discount_value = p_discount_value,
          is_active = coalesce(p_is_active, false)
      where c.id = p_id
      returning c.id, c.code, c.discount_type, c.discount_value, c.is_active, c.created_at, c.updated_at;
    if not found then
      raise exception using errcode = 'P0001', message = 'Coupon was not found. Refresh the list and try again.';
    end if;
  end if;
end;
$$;

create or replace function public.admin_delete_acst_coupon(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  delete from private.acst_coupons where id = p_id;
  get diagnostics v_deleted = row_count;
  return v_deleted = 1;
end;
$$;

-- Current ACST checkout base fee is ₹200. The next pricing release will read
-- this from the selected course's active fee plan. This RPC makes coupon
-- lookup dynamic now, while the payment-intent RPC independently recalculates it.
create or replace function public.api_quote_acst_coupon(p_coupon_code text)
returns table (
  coupon_code text,
  discount_type text,
  discount_value numeric,
  base_fee_paise bigint,
  discount_paise bigint,
  final_fee_paise bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text := upper(btrim(coalesce(p_coupon_code, '')));
  v_type text;
  v_value numeric(10,2);
  v_base bigint := 20000;
  v_discount bigint;
begin
  if v_code = '' then
    raise exception using errcode = 'P0001', message = 'Please enter a coupon code.';
  end if;

  select c.discount_type, c.discount_value
    into v_type, v_value
  from private.acst_coupons c
  where c.code = v_code and c.is_active = true;

  if not found then
    raise exception using errcode = 'P0001', message = 'This coupon code is invalid or inactive. Please check and try again.';
  end if;

  if v_type = 'fixed' then
    v_discount := round(v_value * 100)::bigint;
  else
    v_discount := round(v_base * v_value / 100)::bigint;
  end if;

  if v_discount >= v_base then
    raise exception using errcode = 'P0001', message = 'This coupon discount must be less than the ACST registration fee.';
  end if;

  return query select v_code, v_type, v_value, v_base, v_discount, v_base - v_discount;
end;
$$;

revoke all on function public.admin_list_acst_coupons() from public, anon, authenticated;
revoke all on function public.admin_save_acst_coupon(uuid, text, text, numeric, boolean) from public, anon, authenticated;
revoke all on function public.admin_delete_acst_coupon(uuid) from public, anon, authenticated;
revoke all on function public.api_quote_acst_coupon(text) from public, anon, authenticated;
grant execute on function public.admin_list_acst_coupons() to service_role;
grant execute on function public.admin_save_acst_coupon(uuid, text, text, numeric, boolean) to service_role;
grant execute on function public.admin_delete_acst_coupon(uuid) to service_role;
grant execute on function public.api_quote_acst_coupon(text) to service_role;

commit;
