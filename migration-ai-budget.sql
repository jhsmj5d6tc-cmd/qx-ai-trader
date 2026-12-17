-- QX AI Trader: server-only monthly AI usage budget.
-- Apply only to the dedicated QX AI Trader Supabase project.
-- Browser roles receive no table access; RPC execution is service_role-only.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.qx_ai_budget_months (
  month_start date primary key,
  monthly_limit_usd numeric(12,8) not null check (monthly_limit_usd > 0),
  reserved_usd numeric(12,8) not null default 0 check (reserved_usd >= 0),
  spent_usd numeric(12,8) not null default 0 check (spent_usd >= 0),
  updated_at timestamptz not null default now()
);
alter table private.qx_ai_budget_months enable row level security;
revoke all on table private.qx_ai_budget_months from public, anon, authenticated, service_role;

create table if not exists private.qx_ai_budget_reservations (
  request_id uuid primary key,
  month_start date not null references private.qx_ai_budget_months(month_start),
  model text not null check (length(model) between 1 and 128),
  reserved_usd numeric(12,8) not null check (reserved_usd > 0),
  actual_usd numeric(12,8),
  status text not null default 'reserved' check (status in ('reserved','settled')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  check ((status = 'reserved' and actual_usd is null and settled_at is null)
      or (status = 'settled' and actual_usd is not null and settled_at is not null))
);
alter table private.qx_ai_budget_reservations enable row level security;
revoke all on table private.qx_ai_budget_reservations from public, anon, authenticated, service_role;
create index if not exists qx_ai_budget_reservations_month_start_idx
  on private.qx_ai_budget_reservations(month_start);

create or replace function public.qx_ai_budget_reserve(
  p_request_id uuid,
  p_model text,
  p_reserved_usd numeric,
  p_monthly_limit_usd numeric
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_month date := date_trunc('month', timezone('utc', now()))::date;
  v_existing private.qx_ai_budget_reservations%rowtype;
  v_budget private.qx_ai_budget_months%rowtype;
begin
  if p_request_id is null or p_model is null or length(p_model) not between 1 and 128
     or p_reserved_usd is null or p_reserved_usd <= 0
     or p_monthly_limit_usd is null or p_monthly_limit_usd <= 0
     or p_reserved_usd > p_monthly_limit_usd then
    raise exception 'INVALID_AI_BUDGET_RESERVATION';
  end if;

  select * into v_existing
    from private.qx_ai_budget_reservations
   where request_id = p_request_id
   for update;
  if found then
    if v_existing.model <> p_model or v_existing.reserved_usd <> p_reserved_usd then
      raise exception 'AI_BUDGET_REQUEST_ID_CONFLICT';
    end if;
    return jsonb_build_object('allowed', true, 'duplicate', true, 'status', v_existing.status);
  end if;

  insert into private.qx_ai_budget_months(month_start, monthly_limit_usd)
  values (v_month, p_monthly_limit_usd)
  on conflict (month_start) do nothing;

  select * into v_budget
    from private.qx_ai_budget_months
   where month_start = v_month
   for update;

  update private.qx_ai_budget_months
     set monthly_limit_usd = p_monthly_limit_usd,
         updated_at = now()
   where month_start = v_month;

  if v_budget.spent_usd + v_budget.reserved_usd + p_reserved_usd > p_monthly_limit_usd then
    return jsonb_build_object('allowed', false, 'duplicate', false, 'status', 'limit_reached');
  end if;

  insert into private.qx_ai_budget_reservations(request_id, month_start, model, reserved_usd)
  values (p_request_id, v_month, p_model, p_reserved_usd);

  update private.qx_ai_budget_months
     set reserved_usd = reserved_usd + p_reserved_usd,
         updated_at = now()
   where month_start = v_month;

  return jsonb_build_object('allowed', true, 'duplicate', false, 'status', 'reserved');
end;
$function$;

create or replace function public.qx_ai_budget_settle(
  p_request_id uuid,
  p_actual_usd numeric
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_reservation private.qx_ai_budget_reservations%rowtype;
begin
  if p_request_id is null or p_actual_usd is null or p_actual_usd < 0 then
    raise exception 'INVALID_AI_BUDGET_SETTLEMENT';
  end if;

  select * into v_reservation
    from private.qx_ai_budget_reservations
   where request_id = p_request_id
   for update;

  if not found then
    return false;
  end if;
  if v_reservation.status = 'settled' then
    return v_reservation.actual_usd = p_actual_usd;
  end if;
  if p_actual_usd > v_reservation.reserved_usd then
    raise exception 'AI_BUDGET_SETTLEMENT_EXCEEDS_RESERVATION';
  end if;

  update private.qx_ai_budget_months
     set reserved_usd = greatest(0, reserved_usd - v_reservation.reserved_usd),
         spent_usd = spent_usd + p_actual_usd,
         updated_at = now()
   where month_start = v_reservation.month_start;

  update private.qx_ai_budget_reservations
     set actual_usd = p_actual_usd,
         status = 'settled',
         settled_at = now()
   where request_id = p_request_id;

  return true;
end;
$function$;

revoke all on function public.qx_ai_budget_reserve(uuid,text,numeric,numeric) from public, anon, authenticated;
revoke all on function public.qx_ai_budget_settle(uuid,numeric) from public, anon, authenticated;
grant execute on function public.qx_ai_budget_reserve(uuid,text,numeric,numeric) to service_role;
grant execute on function public.qx_ai_budget_settle(uuid,numeric) to service_role;

commit;
