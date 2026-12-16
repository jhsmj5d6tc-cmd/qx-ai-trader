-- QX AI TRADER: foundational database objects for the current API.
-- REVIEW ONLY: do not run until reviewed against the live Supabase project.
-- This migration does NOT enable live trading or implement audited chain adapters.
-- It provides the server RPCs currently called by server.js. Worker execution
-- queue RPCs/tables are deliberately excluded pending a separate schema review.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.qx_ai_budget_requests (
  request_id uuid primary key,
  month_start date not null,
  model text not null check (length(model) between 1 and 120),
  reserved_usd numeric(18,8) not null check (reserved_usd > 0),
  actual_usd numeric(18,8),
  status text not null default 'reserved' check (status in ('reserved','settled')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  check (actual_usd is null or actual_usd >= 0),
  check ((status = 'reserved' and actual_usd is null and settled_at is null)
      or (status = 'settled' and actual_usd is not null and settled_at is not null))
);
create index if not exists qx_ai_budget_requests_month_idx
  on private.qx_ai_budget_requests(month_start, status);

create table if not exists private.qx_trading_authorizations (
  id uuid primary key default gen_random_uuid(),
  network text not null check (network in ('solana','bsc')),
  wallet text not null,
  budget_usd numeric(18,6) not null check (budget_usd between 50 and 100000),
  max_trade_usd numeric(18,6) not null check (max_trade_usd > 0),
  risk_profile text not null check (risk_profile in ('low','medium','high')),
  max_daily_loss_usd numeric(18,6) not null check (max_daily_loss_usd > 0),
  max_slippage_bps integer not null check (max_slippage_bps between 10 and 100),
  stop_loss_pct numeric(8,4) not null check (stop_loss_pct between 0.5 and 50),
  take_profit_pct numeric(8,4) not null check (take_profit_pct between 0.5 and 500),
  max_open_positions integer not null check (max_open_positions between 1 and 20),
  authorization_message_hash text not null check (authorization_message_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'active' check (status in ('active','revoked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique(network, wallet),
  check (max_trade_usd <= budget_usd),
  check (max_daily_loss_usd <= budget_usd)
);

create table if not exists private.qx_dry_run_sessions (
  id uuid primary key default gen_random_uuid(),
  network text not null check (network = 'solana'),
  wallet text not null,
  status text not null default 'active' check (status in ('active','stopped')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(network, wallet)
);

create table if not exists private.qx_dry_run_trades (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references private.qx_dry_run_sessions(id),
  network text not null check (network = 'solana'),
  wallet text not null,
  token_mint text not null,
  side text not null check (side in ('buy','sell')),
  notional_usd numeric(18,6) not null check (notional_usd > 0),
  budget_usd numeric(18,6) not null check (budget_usd >= 50),
  max_trade_usd numeric(18,6) not null check (max_trade_usd > 0),
  max_daily_loss_usd numeric(18,6) not null check (max_daily_loss_usd > 0),
  max_slippage_bps integer not null check (max_slippage_bps between 10 and 100),
  platform_fee_amount numeric(18,6) not null check (platform_fee_amount >= 0),
  fee_wallet text not null,
  idempotency_key text not null unique check (length(idempotency_key) between 16 and 128),
  status text not null default 'dry_run' check (status = 'dry_run'),
  created_at timestamptz not null default now(),
  check (notional_usd <= max_trade_usd),
  check (max_trade_usd <= budget_usd),
  check (max_daily_loss_usd <= budget_usd)
);
create index if not exists qx_dry_run_trades_wallet_created_idx
  on private.qx_dry_run_trades(wallet, created_at desc);

create or replace function public.qx_ai_budget_reserve(
  p_request_id uuid, p_model text, p_reserved_usd numeric, p_monthly_limit_usd numeric
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare
  v_month date := pg_catalog.date_trunc('month', pg_catalog.now())::date;
  v_used numeric(18,8);
begin
  if p_request_id is null or p_model is null or pg_catalog.length(pg_catalog.btrim(p_model)) not between 1 and 120
     or p_reserved_usd is null or p_reserved_usd <= 0
     or p_monthly_limit_usd is null or p_monthly_limit_usd <= 0
     or p_reserved_usd > p_monthly_limit_usd then
    raise exception 'INVALID_AI_BUDGET_RESERVATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('qx_ai_budget:' || v_month::text));
  if exists (select 1 from private.qx_ai_budget_requests r where r.request_id = p_request_id) then
    return pg_catalog.jsonb_build_object('allowed', true, 'duplicate', true);
  end if;

  select coalesce(sum(case when r.status = 'reserved' then r.reserved_usd else r.actual_usd end),0)
    into v_used
    from private.qx_ai_budget_requests r where r.month_start = v_month;

  if v_used + p_reserved_usd > p_monthly_limit_usd then
    return pg_catalog.jsonb_build_object('allowed', false, 'usedUsd', v_used);
  end if;

  insert into private.qx_ai_budget_requests(request_id,month_start,model,reserved_usd)
  values(p_request_id,v_month,pg_catalog.btrim(p_model),p_reserved_usd);
  return pg_catalog.jsonb_build_object('allowed', true, 'reservedUsd', p_reserved_usd);
end;
$function$;

create or replace function public.qx_ai_budget_settle(
  p_request_id uuid, p_actual_usd numeric
) returns boolean
language plpgsql security definer set search_path = ''
as $function$
declare v_row private.qx_ai_budget_requests%rowtype;
begin
  if p_request_id is null or p_actual_usd is null or p_actual_usd < 0 then
    raise exception 'INVALID_AI_BUDGET_SETTLEMENT';
  end if;
  select * into v_row from private.qx_ai_budget_requests
   where request_id = p_request_id for update;
  if not found then return false; end if;
  if v_row.status = 'settled' then return v_row.actual_usd = p_actual_usd; end if;
  if p_actual_usd > v_row.reserved_usd then raise exception 'AI_BUDGET_SETTLEMENT_EXCEEDS_RESERVATION'; end if;
  update private.qx_ai_budget_requests
     set actual_usd = p_actual_usd, status = 'settled', settled_at = pg_catalog.now()
   where request_id = p_request_id;
  return true;
end;
$function$;

create or replace function public.qx_create_trading_authorization(
  p_network text, p_wallet text, p_budget_usd numeric, p_max_trade_usd numeric,
  p_risk_profile text, p_max_daily_loss_usd numeric, p_max_slippage_bps integer,
  p_stop_loss_pct numeric, p_take_profit_pct numeric, p_max_open_positions integer,
  p_authorization_message_hash text
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare
  v_row private.qx_trading_authorizations%rowtype;
  v_cap numeric(18,6);
begin
  if p_network is null or p_network not in ('solana','bsc') or p_wallet is null or pg_catalog.length(pg_catalog.btrim(p_wallet)) not between 32 and 64
     or p_budget_usd is null or p_budget_usd not between 50 and 100000
     or p_risk_profile not in ('low','medium','high')
     or p_max_trade_usd is null or p_max_daily_loss_usd is null
     or p_max_slippage_bps is null or p_max_slippage_bps not between 10 and 100
     or p_stop_loss_pct is null or p_stop_loss_pct not between 0.5 and 50
     or p_take_profit_pct is null or p_take_profit_pct not between 0.5 and 500
     or p_max_open_positions is null or p_max_open_positions not between 1 and 20
     or p_authorization_message_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_TRADING_AUTHORIZATION';
  end if;
  v_cap := floor(p_budget_usd * case p_risk_profile when 'low' then 0.02 when 'medium' then 0.05 else 0.10 end * 100) / 100;
  if p_max_trade_usd <= 0 or p_max_trade_usd > v_cap or p_max_daily_loss_usd <= 0 or p_max_daily_loss_usd > p_budget_usd then
    raise exception 'TRADING_AUTHORIZATION_RISK_LIMIT_EXCEEDED';
  end if;

  insert into private.qx_trading_authorizations(
    network,wallet,budget_usd,max_trade_usd,risk_profile,max_daily_loss_usd,
    max_slippage_bps,stop_loss_pct,take_profit_pct,max_open_positions,authorization_message_hash,status,revoked_at
  ) values (
    p_network,pg_catalog.btrim(p_wallet),p_budget_usd,p_max_trade_usd,p_risk_profile,p_max_daily_loss_usd,
    p_max_slippage_bps,p_stop_loss_pct,p_take_profit_pct,p_max_open_positions,p_authorization_message_hash,'active',null
  )
  on conflict(network,wallet) do update set
    budget_usd=excluded.budget_usd,max_trade_usd=excluded.max_trade_usd,
    risk_profile=excluded.risk_profile,max_daily_loss_usd=excluded.max_daily_loss_usd,
    max_slippage_bps=excluded.max_slippage_bps,stop_loss_pct=excluded.stop_loss_pct,
    take_profit_pct=excluded.take_profit_pct,max_open_positions=excluded.max_open_positions,
    authorization_message_hash=excluded.authorization_message_hash,status='active',
    revoked_at=null,updated_at=pg_catalog.now()
  returning * into v_row;
  return pg_catalog.jsonb_build_object(
    'id',v_row.id,'network',v_row.network,'wallet',v_row.wallet,'status',v_row.status,
    'budgetUsd',v_row.budget_usd,'maxTradeUsd',v_row.max_trade_usd,
    'riskProfile',v_row.risk_profile,'maxDailyLossUsd',v_row.max_daily_loss_usd,
    'maxSlippageBps',v_row.max_slippage_bps,'stopLossPct',v_row.stop_loss_pct,
    'takeProfitPct',v_row.take_profit_pct,'maxOpenPositions',v_row.max_open_positions,
    'createdAt',v_row.created_at,'updatedAt',v_row.updated_at,
    'expiresAt',v_row.updated_at+interval '120 minutes'
  );
end;
$function$;

create or replace function public.qx_get_trading_authorization(p_network text,p_wallet text)
returns jsonb language plpgsql security definer set search_path = ''
as $function$
declare v_row private.qx_trading_authorizations%rowtype;
begin
  select * into v_row from private.qx_trading_authorizations
   where network=p_network and wallet=p_wallet;
  if not found then return pg_catalog.jsonb_build_object('authorized',false,'status','none'); end if;
  return pg_catalog.jsonb_build_object(
    'authorized',(v_row.status='active' and v_row.updated_at>pg_catalog.now()-interval '120 minutes'),
    'expiresAt',v_row.updated_at+interval '120 minutes','id',v_row.id,'network',v_row.network,'wallet',v_row.wallet,
    'status',v_row.status,'budgetUsd',v_row.budget_usd,'maxTradeUsd',v_row.max_trade_usd,
    'riskProfile',v_row.risk_profile,'maxDailyLossUsd',v_row.max_daily_loss_usd,
    'maxSlippageBps',v_row.max_slippage_bps,'stopLossPct',v_row.stop_loss_pct,
    'takeProfitPct',v_row.take_profit_pct,'maxOpenPositions',v_row.max_open_positions,
    'createdAt',v_row.created_at,'updatedAt',v_row.updated_at
  );
end;
$function$;

create or replace function public.qx_revoke_trading_authorization(p_network text,p_wallet text)
returns jsonb language plpgsql security definer set search_path = ''
as $function$
declare v_row private.qx_trading_authorizations%rowtype;
begin
  update private.qx_trading_authorizations set status='revoked',revoked_at=pg_catalog.now(),updated_at=pg_catalog.now()
   where network=p_network and wallet=p_wallet returning * into v_row;
  if not found then return pg_catalog.jsonb_build_object('revoked',false,'status','none'); end if;
  return pg_catalog.jsonb_build_object('revoked',true,'id',v_row.id,'network',v_row.network,'wallet',v_row.wallet,'status',v_row.status,'revokedAt',v_row.revoked_at);
end;
$function$;

create or replace function public.qx_stop_bot_session(p_network text,p_wallet text)
returns boolean language plpgsql security definer set search_path = ''
as $function$
begin
  update private.qx_dry_run_sessions set status='stopped',updated_at=pg_catalog.now()
   where network=p_network and wallet=p_wallet and status='active';
  return true;
end;
$function$;

create or replace function public.qx_stop_bnb_bot_session(p_wallet text)
returns boolean language plpgsql security definer set search_path = ''
as $function$
begin
  -- No BNB live-session table is provisioned by this paper-trading foundation.
  -- This function is intentionally a safe no-op until the BNB adapter/schema is audited.
  return true;
end;
$function$;

create or replace function public.qx_record_solana_dry_run_intent(
  p_wallet text,p_token_mint text,p_side text,p_notional_usd numeric,
  p_budget_usd numeric,p_max_trade_usd numeric,p_max_daily_loss_usd numeric,
  p_max_slippage_bps integer,p_platform_fee_amount numeric,p_fee_wallet text,
  p_idempotency_key text
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare
  v_session private.qx_dry_run_sessions%rowtype;
  v_trade private.qx_dry_run_trades%rowtype;
  v_created boolean := false;
begin
  if p_wallet is null or pg_catalog.length(pg_catalog.btrim(p_wallet)) not between 32 and 44
     or p_token_mint is null or pg_catalog.length(pg_catalog.btrim(p_token_mint)) not between 32 and 44
     or p_side not in ('buy','sell') or p_notional_usd is null or p_notional_usd <= 0
     or p_budget_usd is null or p_budget_usd not between 50 and 100000
     or p_max_trade_usd is null or p_max_trade_usd <= 0 or p_max_trade_usd > p_budget_usd
     or p_notional_usd > p_max_trade_usd
     or p_max_daily_loss_usd is null or p_max_daily_loss_usd <= 0 or p_max_daily_loss_usd > p_budget_usd
     or p_max_slippage_bps not between 10 and 100
     or p_platform_fee_amount is null or p_platform_fee_amount < 0
     or p_fee_wallet is null or pg_catalog.length(pg_catalog.btrim(p_fee_wallet)) not between 32 and 44
     or p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9:_-]{16,128}$' then
    raise exception 'INVALID_SOLANA_DRY_RUN_INTENT';
  end if;

  insert into private.qx_dry_run_sessions(network,wallet,status)
  values('solana',pg_catalog.btrim(p_wallet),'active')
  on conflict(network,wallet) do update set
    status='active',updated_at=pg_catalog.now()
  returning * into v_session;

  insert into private.qx_dry_run_trades(
    session_id,network,wallet,token_mint,side,notional_usd,budget_usd,max_trade_usd,
    max_daily_loss_usd,max_slippage_bps,platform_fee_amount,fee_wallet,idempotency_key
  ) values (
    v_session.id,'solana',pg_catalog.btrim(p_wallet),pg_catalog.btrim(p_token_mint),p_side,p_notional_usd,
    p_budget_usd,p_max_trade_usd,p_max_daily_loss_usd,p_max_slippage_bps,p_platform_fee_amount,
    pg_catalog.btrim(p_fee_wallet),p_idempotency_key
  ) on conflict(idempotency_key) do nothing returning * into v_trade;

  if found then
    v_created := true;
  else
    select * into v_trade from private.qx_dry_run_trades where idempotency_key=p_idempotency_key;
    if not found or v_trade.wallet <> pg_catalog.btrim(p_wallet)
       or v_trade.token_mint <> pg_catalog.btrim(p_token_mint)
       or v_trade.side <> p_side or v_trade.notional_usd <> p_notional_usd then
      raise exception 'IDEMPOTENCY_KEY_CONFLICT';
    end if;
  end if;

  return pg_catalog.jsonb_build_object(
    'created',v_created,
    'trade',pg_catalog.jsonb_build_object(
      'id',v_trade.id,'session_id',v_trade.session_id,'network',v_trade.network,
      'wallet',v_trade.wallet,'token_mint',v_trade.token_mint,'side',v_trade.side,
      'notional_usd',v_trade.notional_usd,'platform_fee_amount',v_trade.platform_fee_amount,
      'status',v_trade.status,'created_at',v_trade.created_at
    )
  );
end;
$function$;

revoke all on function public.qx_ai_budget_reserve(uuid,text,numeric,numeric) from public,anon,authenticated;
revoke all on function public.qx_ai_budget_settle(uuid,numeric) from public,anon,authenticated;
revoke all on function public.qx_create_trading_authorization(text,text,numeric,numeric,text,numeric,integer,numeric,numeric,integer,text) from public,anon,authenticated;
revoke all on function public.qx_get_trading_authorization(text,text) from public,anon,authenticated;
revoke all on function public.qx_revoke_trading_authorization(text,text) from public,anon,authenticated;
revoke all on function public.qx_stop_bot_session(text,text) from public,anon,authenticated;
revoke all on function public.qx_stop_bnb_bot_session(text) from public,anon,authenticated;
revoke all on function public.qx_record_solana_dry_run_intent(text,text,text,numeric,numeric,numeric,numeric,integer,numeric,text,text) from public,anon,authenticated;

grant execute on function public.qx_ai_budget_reserve(uuid,text,numeric,numeric) to service_role;
grant execute on function public.qx_ai_budget_settle(uuid,numeric) to service_role;
grant execute on function public.qx_create_trading_authorization(text,text,numeric,numeric,text,numeric,integer,numeric,numeric,integer,text) to service_role;
grant execute on function public.qx_get_trading_authorization(text,text) to service_role;
grant execute on function public.qx_revoke_trading_authorization(text,text) to service_role;
grant execute on function public.qx_stop_bot_session(text,text) to service_role;
grant execute on function public.qx_stop_bnb_bot_session(text) to service_role;
grant execute on function public.qx_record_solana_dry_run_intent(text,text,text,numeric,numeric,numeric,numeric,integer,numeric,text,text) to service_role;

commit;
