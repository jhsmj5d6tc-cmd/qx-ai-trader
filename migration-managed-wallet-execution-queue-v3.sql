-- QX managed Solana execution queue v3 (proposal only; NOT applied).
-- Apply after migration-foundation.sql and migration-qx-managed-wallets.sql.
-- Stores no wallet keys. Only the service-role worker may access queue records.

begin;

create table if not exists private.qx_execution_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_wallet text not null check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  network text not null default 'solana' check (network='solana'),
  execution_mode text not null default 'managed_wallet' check (execution_mode='managed_wallet'),
  platform_fee_bps integer not null default 50 check (platform_fee_bps=50),
  job_data jsonb not null check (pg_catalog.jsonb_typeof(job_data)='object'),
  idempotency_key text not null unique check (idempotency_key ~ '^[A-Za-z0-9:_-]{16,128}$'),
  status text not null default 'queued'
    check (status in ('queued','processing','submitted','needs_reconciliation','confirmed','failed')),
  attempts integer not null default 0 check (attempts>=0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 5),
  worker_id text, locked_until timestamptz,
  tx_signature text,
  signed_tx_ciphertext text, signed_tx_iv text, signed_tx_auth_tag text, signed_tx_key_version text,
  prepare_metadata jsonb not null default '{}'::jsonb
    check (pg_catalog.jsonb_typeof(prepare_metadata)='object'),
  prepared_at timestamptz, broadcast_started_at timestamptz, submitted_at timestamptz,
  chain_confirmation_status text, failure_code text,
  result jsonb not null default '{}'::jsonb check (pg_catalog.jsonb_typeof(result)='object'),
  last_reconciled_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists qx_execution_jobs_claim_idx
  on private.qx_execution_jobs(status,network,created_at) where status='queued';
create index if not exists qx_execution_jobs_reconcile_idx
  on private.qx_execution_jobs(status,updated_at)
  where status in ('submitted','needs_reconciliation');

create table if not exists private.qx_execution_events (
  id bigint generated always as identity primary key,
  owner_wallet text not null, event_type text not null,
  network text not null check (network='solana'),
  tx_signature text, details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists qx_execution_events_owner_created_idx
  on private.qx_execution_events(owner_wallet,created_at desc);

create table if not exists private.qx_managed_wallet_trading_controls (
  owner_wallet text primary key check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  state text not null default 'stopped' check (state in ('running','stopped')),
  started_at timestamptz, stopped_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists private.qx_execution_budget_reservations (
  job_id uuid primary key references private.qx_execution_jobs(id) on delete restrict,
  authorization_id uuid not null references private.qx_trading_authorizations(id) on delete restrict,
  authorization_updated_at timestamptz not null,
  owner_wallet text not null,
  reserved_usd numeric(20,8) not null check (reserved_usd>0),
  actual_usd numeric(20,8),
  status text not null default 'reserved' check (status in ('reserved','settled','released')),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check ((status='settled' and actual_usd is not null) or status<>'settled')
);
create index if not exists qx_execution_budget_auth_idx
  on private.qx_execution_budget_reservations(authorization_id,authorization_updated_at,status);

create table if not exists private.qx_execution_positions (
  owner_wallet text not null check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  token_mint text not null check (token_mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  amount_raw numeric(40,0) not null default 0 check (amount_raw>=0),
  updated_at timestamptz not null default now(),
  primary key(owner_wallet,token_mint)
);
create index if not exists qx_execution_positions_owner_open_idx
  on private.qx_execution_positions(owner_wallet,token_mint) where amount_raw>0;

create table if not exists private.qx_execution_worker_heartbeats (
  worker_id text primary key check (length(btrim(worker_id)) between 8 and 128),
  networks text[] not null check (cardinality(networks)>0),
  started_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

alter table private.qx_execution_jobs enable row level security;
alter table private.qx_execution_events enable row level security;
alter table private.qx_managed_wallet_trading_controls enable row level security;
alter table private.qx_execution_budget_reservations enable row level security;
alter table private.qx_execution_positions enable row level security;
alter table private.qx_execution_worker_heartbeats enable row level security;
revoke all on table private.qx_execution_jobs from public,anon,authenticated,service_role;
revoke all on table private.qx_execution_events from public,anon,authenticated,service_role;
revoke all on table private.qx_managed_wallet_trading_controls from public,anon,authenticated,service_role;
revoke all on table private.qx_execution_budget_reservations from public,anon,authenticated,service_role;
revoke all on table private.qx_execution_positions from public,anon,authenticated,service_role;
revoke all on table private.qx_execution_worker_heartbeats from public,anon,authenticated,service_role;


create or replace function public.qx_execution_worker_heartbeat(
  p_worker_id text,p_networks text[]
) returns boolean language plpgsql security definer set search_path=''
as $function$
begin
  if p_worker_id is null or pg_catalog.length(pg_catalog.btrim(p_worker_id)) not between 8 and 128
     or p_networks is null or pg_catalog.cardinality(p_networks)<1
     or exists(select 1 from pg_catalog.unnest(p_networks) n where n<>'solana') then
    raise exception 'INVALID_EXECUTION_WORKER_HEARTBEAT';
  end if;
  insert into private.qx_execution_worker_heartbeats(worker_id,networks,last_seen_at)
  values(p_worker_id,p_networks,pg_catalog.now())
  on conflict(worker_id) do update
    set networks=excluded.networks,last_seen_at=pg_catalog.now();
  return true;
end;
$function$;
revoke all on function public.qx_execution_worker_heartbeat(text,text[]) from public,anon,authenticated;
grant execute on function public.qx_execution_worker_heartbeat(text,text[]) to service_role;

create or replace function public.qx_execution_worker_health()
returns jsonb language sql stable security definer set search_path=''
as $function$
  select pg_catalog.jsonb_build_object(
    'ready',exists(select 1 from private.qx_execution_worker_heartbeats h
      where 'solana'=any(h.networks) and h.last_seen_at>pg_catalog.now()-interval '60 seconds'),
    'lastSeenAt',(select pg_catalog.max(h.last_seen_at) from private.qx_execution_worker_heartbeats h
      where 'solana'=any(h.networks)),
    'workerCount',(select pg_catalog.count(*) from private.qx_execution_worker_heartbeats h
      where 'solana'=any(h.networks) and h.last_seen_at>pg_catalog.now()-interval '60 seconds')
  );
$function$;
revoke all on function public.qx_execution_worker_health() from public,anon,authenticated;
grant execute on function public.qx_execution_worker_health() to service_role;

create or replace function public.qx_managed_wallet_trading_get_state(p_owner_wallet text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_row private.qx_managed_wallet_trading_controls%rowtype;
begin
  if p_owner_wallet is null or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
    raise exception 'INVALID_MANAGED_TRADING_OWNER';
  end if;
  select * into v_row from private.qx_managed_wallet_trading_controls where owner_wallet=p_owner_wallet;
  if not found then return pg_catalog.jsonb_build_object('ownerWallet',p_owner_wallet,'state','stopped'); end if;
  if v_row.state='running' and not exists (
    select 1 from private.qx_trading_authorizations a where a.network='solana'
      and a.wallet=p_owner_wallet and a.status='active'
      and a.updated_at>pg_catalog.now()-interval '120 minutes'
  ) then
    return pg_catalog.jsonb_build_object('ownerWallet',p_owner_wallet,'state','stopped',
      'reason','TRADING_AUTHORIZATION_EXPIRED');
  end if;
  return pg_catalog.jsonb_build_object('ownerWallet',v_row.owner_wallet,'state',v_row.state,
    'startedAt',v_row.started_at,'stoppedAt',v_row.stopped_at);
end;
$function$;
revoke all on function public.qx_managed_wallet_trading_get_state(text) from public,anon,authenticated;
grant execute on function public.qx_managed_wallet_trading_get_state(text) to service_role;

create or replace function public.qx_managed_wallet_trading_set_state(p_owner_wallet text,p_state text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_auth private.qx_trading_authorizations%rowtype;
  v_row private.qx_managed_wallet_trading_controls%rowtype;
begin
  if p_owner_wallet is null or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_state is null or p_state not in ('running','stopped') then
    raise exception 'INVALID_MANAGED_TRADING_STATE';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));
  if p_state='running' then
    if not exists (select 1 from private.qx_managed_wallets w
      where w.owner_wallet=p_owner_wallet and w.network='solana' and w.status='active') then
      raise exception 'MANAGED_WALLET_NOT_ACTIVE';
    end if;
    select * into v_auth from private.qx_trading_authorizations a
      where a.network='solana' and a.wallet=p_owner_wallet and a.status='active'
        and a.updated_at>pg_catalog.now()-interval '120 minutes';
    if not found then raise exception 'TRADING_AUTHORIZATION_MISSING_OR_EXPIRED'; end if;
  end if;
  insert into private.qx_managed_wallet_trading_controls(owner_wallet,state,started_at,stopped_at,updated_at)
  values(p_owner_wallet,p_state,
    case when p_state='running' then pg_catalog.now() else null end,
    case when p_state='stopped' then pg_catalog.now() else null end,pg_catalog.now())
  on conflict(owner_wallet) do update set state=excluded.state,
    started_at=case when excluded.state='running' then pg_catalog.now()
      else qx_managed_wallet_trading_controls.started_at end,
    stopped_at=case when excluded.state='stopped' then pg_catalog.now() else null end,
    updated_at=pg_catalog.now()
  returning * into v_row;
  if p_state='stopped' then
    update private.qx_execution_jobs set status='failed',
      failure_code='USER_STOPPED_BEFORE_BROADCAST',
      result=pg_catalog.jsonb_build_object('stoppedByOwner',true),
      signed_tx_ciphertext=null,signed_tx_iv=null,signed_tx_auth_tag=null,signed_tx_key_version=null,
      updated_at=pg_catalog.now()
    where owner_wallet=p_owner_wallet
      and (status='queued' or (status='processing' and broadcast_started_at is null));
    update private.qx_execution_budget_reservations r set status='released',updated_at=pg_catalog.now()
      from private.qx_execution_jobs j
     where r.job_id=j.id and j.owner_wallet=p_owner_wallet
       and j.failure_code='USER_STOPPED_BEFORE_BROADCAST' and r.status='reserved';
  end if;
  return pg_catalog.jsonb_build_object('ownerWallet',v_row.owner_wallet,'state',v_row.state,
    'startedAt',v_row.started_at,'stoppedAt',v_row.stopped_at);
end;
$function$;
revoke all on function public.qx_managed_wallet_trading_set_state(text,text) from public,anon,authenticated;
grant execute on function public.qx_managed_wallet_trading_set_state(text,text) to service_role;

create or replace function public.qx_revoke_trading_authorization(p_network text,p_wallet text)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_row private.qx_trading_authorizations%rowtype;
begin
  if p_network is null or p_network not in ('solana','bsc')
     or p_wallet is null or pg_catalog.length(pg_catalog.btrim(p_wallet)) not between 32 and 64 then
    raise exception 'INVALID_TRADING_AUTHORIZATION_REVOCATION';
  end if;
  update private.qx_trading_authorizations
     set status='revoked',revoked_at=pg_catalog.now(),updated_at=pg_catalog.now()
   where network=p_network and wallet=p_wallet
   returning * into v_row;
  if not found then return pg_catalog.jsonb_build_object('revoked',false,'status','none'); end if;
  if p_network='solana' then
    update private.qx_managed_wallet_trading_controls
       set state='stopped',stopped_at=pg_catalog.now(),updated_at=pg_catalog.now()
     where owner_wallet=p_wallet;
    update private.qx_execution_jobs
       set status='failed',failure_code='AUTHORIZATION_REVOKED_BEFORE_BROADCAST',
           result=pg_catalog.jsonb_build_object('authorizationRevoked',true),
           signed_tx_ciphertext=null,signed_tx_iv=null,signed_tx_auth_tag=null,
           signed_tx_key_version=null,updated_at=pg_catalog.now()
     where owner_wallet=p_wallet
       and (status='queued' or (status='processing' and broadcast_started_at is null));
    update private.qx_execution_budget_reservations r
       set status='released',updated_at=pg_catalog.now()
      from private.qx_execution_jobs j
     where r.job_id=j.id and j.owner_wallet=p_wallet
       and j.failure_code='AUTHORIZATION_REVOKED_BEFORE_BROADCAST'
       and r.status='reserved';
  end if;
  return pg_catalog.jsonb_build_object('revoked',true,'id',v_row.id,
    'network',v_row.network,'wallet',v_row.wallet,'status',v_row.status,
    'revokedAt',v_row.revoked_at);
end;
$function$;
revoke all on function public.qx_revoke_trading_authorization(text,text) from public,anon,authenticated;
grant execute on function public.qx_revoke_trading_authorization(text,text) to service_role;

create or replace function public.qx_execution_job_enqueue_managed(
  p_owner_wallet text,p_token_mint text,p_side text,p_amount_raw text,
  p_notional_usd numeric,p_slippage_bps integer,p_idempotency_key text
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_auth private.qx_trading_authorizations%rowtype;
  v_job private.qx_execution_jobs%rowtype;
  v_open_count integer;
  v_reserved numeric(20,8);
  v_data jsonb;
begin
  if p_owner_wallet is null or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_token_mint is null or p_token_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_side is null or p_side not in ('buy','sell')
     or p_amount_raw is null or p_amount_raw !~ '^[1-9][0-9]{0,19}$'
     or p_amount_raw::numeric>18446744073709551615::numeric
     or p_notional_usd is null or p_notional_usd<=0
     or p_slippage_bps is null or p_slippage_bps not between 10 and 100
     or p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9:_-]{16,128}$' then
    raise exception 'INVALID_MANAGED_EXECUTION_JOB';
  end if;
  v_data:=pg_catalog.jsonb_build_object('tokenMint',p_token_mint,'side',p_side,
    'amountRaw',p_amount_raw,'notionalUsd',p_notional_usd,'slippageBps',p_slippage_bps);

  select * into v_job from private.qx_execution_jobs where idempotency_key=p_idempotency_key;
  if found then
    if v_job.owner_wallet<>p_owner_wallet or (v_job.job_data-'maxTradeUsd'-'budgetUsd'-'authorizationUpdatedAt')<>v_data then
      raise exception 'MANAGED_EXECUTION_IDEMPOTENCY_CONFLICT';
    end if;
    return pg_catalog.jsonb_build_object('id',v_job.id,'ownerWallet',v_job.owner_wallet,
      'network',v_job.network,'executionMode',v_job.execution_mode,
      'platformFeeBps',v_job.platform_fee_bps,'status',v_job.status,'createdAt',v_job.created_at);
  end if;

  if not exists (select 1 from private.qx_managed_wallets w
    where w.owner_wallet=p_owner_wallet and w.network='solana' and w.status='active') then
    raise exception 'MANAGED_WALLET_NOT_ACTIVE';
  end if;
  if not exists (select 1 from private.qx_managed_wallet_trading_controls c
    where c.owner_wallet=p_owner_wallet and c.state='running') then
    raise exception 'MANAGED_TRADING_STOPPED';
  end if;
  select * into v_auth from private.qx_trading_authorizations a
    where a.network='solana' and a.wallet=p_owner_wallet and a.status='active'
      and a.updated_at>pg_catalog.now()-interval '120 minutes' for update;
  if not found then raise exception 'TRADING_AUTHORIZATION_MISSING_OR_EXPIRED'; end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_owner_wallet || ':' || p_token_mint,0)
  );
  if exists(select 1 from private.qx_execution_jobs j
    where j.owner_wallet=p_owner_wallet and j.job_data->>'tokenMint'=p_token_mint
      and j.status in ('queued','processing','submitted','needs_reconciliation')) then
    raise exception 'MANAGED_EXECUTION_POSITION_BUSY';
  end if;
  if p_side='sell' and not exists(select 1 from private.qx_execution_positions p
    where p.owner_wallet=p_owner_wallet and p.token_mint=p_token_mint
      and p.amount_raw>=p_amount_raw::numeric) then
    raise exception 'MANAGED_EXECUTION_POSITION_BALANCE_INSUFFICIENT';
  end if;
  if p_notional_usd>v_auth.max_trade_usd or p_notional_usd>v_auth.budget_usd
     or p_slippage_bps>v_auth.max_slippage_bps then
    raise exception 'MANAGED_EXECUTION_LIMIT_EXCEEDED';
  end if;

  if p_side='buy' then
    select count(*) into v_open_count from (
      select p.token_mint from private.qx_execution_positions p
       where p.owner_wallet=p_owner_wallet and p.amount_raw>0
      union
      select j.job_data->>'tokenMint' from private.qx_execution_jobs j
       where j.owner_wallet=p_owner_wallet
         and j.status in ('queued','processing','submitted','needs_reconciliation')
         and j.job_data->>'side'='buy'
    ) open_tokens;
    if not exists(select 1 from private.qx_execution_positions p
      where p.owner_wallet=p_owner_wallet and p.token_mint=p_token_mint and p.amount_raw>0)
      and not exists(select 1 from private.qx_execution_jobs j
        where j.owner_wallet=p_owner_wallet and j.job_data->>'tokenMint'=p_token_mint
          and j.job_data->>'side'='buy'
          and j.status in ('queued','processing','submitted','needs_reconciliation'))
      and v_open_count>=v_auth.max_open_positions then
      raise exception 'MANAGED_EXECUTION_OPEN_POSITION_LIMIT_REACHED';
    end if;
  end if;

  select coalesce(sum(case when r.status='reserved' then r.reserved_usd
    when r.status='settled' then r.actual_usd else 0 end),0)
    into v_reserved
    from private.qx_execution_budget_reservations r
   where r.authorization_id=v_auth.id and r.authorization_updated_at=v_auth.updated_at
     and r.status in ('reserved','settled');
  if v_reserved+p_notional_usd>v_auth.budget_usd then
    raise exception 'MANAGED_EXECUTION_BUDGET_RESERVED';
  end if;

  insert into private.qx_execution_jobs(owner_wallet,network,execution_mode,platform_fee_bps,job_data,idempotency_key)
  values(p_owner_wallet,'solana','managed_wallet',50,
    v_data || pg_catalog.jsonb_build_object('maxTradeUsd',v_auth.max_trade_usd::text,
      'budgetUsd',v_auth.budget_usd::text,'authorizationUpdatedAt',v_auth.updated_at),p_idempotency_key)
  returning * into v_job;
  insert into private.qx_execution_budget_reservations(job_id,authorization_id,authorization_updated_at,owner_wallet,reserved_usd,status)
  values(v_job.id,v_auth.id,v_auth.updated_at,p_owner_wallet,p_notional_usd,'reserved');
  return pg_catalog.jsonb_build_object('id',v_job.id,'ownerWallet',v_job.owner_wallet,
    'network',v_job.network,'executionMode',v_job.execution_mode,
    'platformFeeBps',v_job.platform_fee_bps,'status',v_job.status,'createdAt',v_job.created_at);
end;
$function$;
revoke all on function public.qx_execution_job_enqueue_managed(text,text,text,text,numeric,integer,text)
  from public,anon,authenticated;
grant execute on function public.qx_execution_job_enqueue_managed(text,text,text,text,numeric,integer,text)
  to service_role;

create or replace function public.qx_execution_job_claim(
  p_worker_id text,p_lease_seconds integer,p_networks text[] default array['solana']::text[]
) returns setof jsonb language plpgsql security definer set search_path=''
as $function$
declare v_job private.qx_execution_jobs%rowtype;
begin
  if p_worker_id is null or pg_catalog.length(pg_catalog.btrim(p_worker_id)) not between 8 and 128
     or p_lease_seconds is null or p_lease_seconds not between 30 and 300
     or p_networks is null or pg_catalog.cardinality(p_networks)<1
     or exists(select 1 from pg_catalog.unnest(p_networks) n where n<>'solana') then
    raise exception 'INVALID_EXECUTION_JOB_CLAIM';
  end if;
  update private.qx_execution_jobs set status='needs_reconciliation',worker_id=null,
    locked_until=null,updated_at=pg_catalog.now()
   where status='processing' and locked_until<=pg_catalog.now() and broadcast_started_at is not null;
  update private.qx_execution_jobs j set
    status=case when j.attempts>=j.max_attempts then 'failed'
      when not exists(select 1 from private.qx_managed_wallet_trading_controls c
        where c.owner_wallet=j.owner_wallet and c.state='running') then 'failed'
      when not exists(select 1 from private.qx_trading_authorizations a
        where a.network='solana' and a.wallet=j.owner_wallet and a.status='active'
          and a.updated_at>pg_catalog.now()-interval '120 minutes'
          and a.updated_at=(j.job_data->>'authorizationUpdatedAt')::timestamptz) then 'failed'
      else 'queued' end,
    worker_id=null,locked_until=null,
    failure_code=case when j.attempts>=j.max_attempts then 'PRE_BROADCAST_RETRY_LIMIT_REACHED'
      when not exists(select 1 from private.qx_managed_wallet_trading_controls c
        where c.owner_wallet=j.owner_wallet and c.state='running') then 'USER_STOPPED_BEFORE_BROADCAST'
      when not exists(select 1 from private.qx_trading_authorizations a
        where a.network='solana' and a.wallet=j.owner_wallet and a.status='active'
          and a.updated_at>pg_catalog.now()-interval '120 minutes'
          and a.updated_at=(j.job_data->>'authorizationUpdatedAt')::timestamptz) then 'TRADING_AUTHORIZATION_EXPIRED'
      else null end,
    tx_signature=null,signed_tx_ciphertext=null,signed_tx_iv=null,signed_tx_auth_tag=null,
    signed_tx_key_version=null,prepare_metadata='{}'::jsonb,prepared_at=null,updated_at=pg_catalog.now()
   where j.status='processing' and j.locked_until<=pg_catalog.now() and j.broadcast_started_at is null;
  update private.qx_execution_jobs j set status='failed',
    failure_code='TRADING_AUTHORIZATION_RENEWED_BEFORE_CLAIM',updated_at=pg_catalog.now()
   where j.status='queued' and not exists(
     select 1 from private.qx_trading_authorizations a
      where a.network='solana' and a.wallet=j.owner_wallet and a.status='active'
        and a.updated_at>pg_catalog.now()-interval '120 minutes'
        and a.updated_at=(j.job_data->>'authorizationUpdatedAt')::timestamptz
   );
  update private.qx_execution_budget_reservations r set status='released',updated_at=pg_catalog.now()
    from private.qx_execution_jobs j
   where r.job_id=j.id and j.status='failed' and j.broadcast_started_at is null and r.status='reserved';

  select * into v_job from private.qx_execution_jobs j
   where j.status='queued' and j.network=any(p_networks) and j.attempts<j.max_attempts
     and exists(select 1 from private.qx_managed_wallet_trading_controls c
       where c.owner_wallet=j.owner_wallet and c.state='running')
     and exists(select 1 from private.qx_trading_authorizations a
       where a.network='solana' and a.wallet=j.owner_wallet and a.status='active'
         and a.updated_at>pg_catalog.now()-interval '120 minutes'
          and a.updated_at=(j.job_data->>'authorizationUpdatedAt')::timestamptz)
   order by j.created_at limit 1 for update of j skip locked;
  if not found then return; end if;
  update private.qx_execution_jobs set status='processing',worker_id=p_worker_id,
    locked_until=pg_catalog.now()+pg_catalog.make_interval(secs=>p_lease_seconds),
    attempts=attempts+1,updated_at=pg_catalog.now()
   where id=v_job.id returning * into v_job;
  return next (v_job.job_data || pg_catalog.jsonb_build_object(
    'id',v_job.id,'ownerWallet',v_job.owner_wallet,'network',v_job.network,
    'executionMode',v_job.execution_mode,'platformFeeBps',v_job.platform_fee_bps,'attempt',v_job.attempts
  ));
end;
$function$;
revoke all on function public.qx_execution_job_claim(text,integer,text[]) from public,anon,authenticated;
grant execute on function public.qx_execution_job_claim(text,integer,text[]) to service_role;

create or replace function public.qx_execution_job_prepare(
  p_job_id uuid,p_worker_id text,p_tx_signature text,p_signed_tx_ciphertext text,
  p_signed_tx_iv text,p_signed_tx_auth_tag text,p_signed_tx_key_version text,
  p_prepare_metadata jsonb default '{}'::jsonb
) returns boolean language plpgsql security definer set search_path=''
as $function$
declare v_count integer;
begin
  if p_job_id is null or p_worker_id is null
     or p_tx_signature is null or pg_catalog.length(p_tx_signature) not between 80 and 100
     or p_tx_signature !~ '^[1-9A-HJ-NP-Za-km-z]+$'
     or p_signed_tx_ciphertext is null or pg_catalog.length(p_signed_tx_ciphertext) not between 1 and 200000
     or p_signed_tx_iv is null or pg_catalog.length(p_signed_tx_iv)>100
     or p_signed_tx_auth_tag is null or pg_catalog.length(p_signed_tx_auth_tag)>100
     or p_signed_tx_key_version is null or pg_catalog.length(p_signed_tx_key_version)>20
     or p_prepare_metadata is null or pg_catalog.jsonb_typeof(p_prepare_metadata)<>'object' then
    raise exception 'INVALID_EXECUTION_JOB_PREPARE';
  end if;
  update private.qx_execution_jobs set tx_signature=p_tx_signature,
    signed_tx_ciphertext=p_signed_tx_ciphertext,signed_tx_iv=p_signed_tx_iv,
    signed_tx_auth_tag=p_signed_tx_auth_tag,signed_tx_key_version=p_signed_tx_key_version,
    prepare_metadata=p_prepare_metadata,prepared_at=pg_catalog.now(),updated_at=pg_catalog.now()
   where id=p_job_id and status='processing' and worker_id=p_worker_id
     and locked_until>pg_catalog.now() and broadcast_started_at is null and prepared_at is null;
  get diagnostics v_count=row_count;
  return v_count=1;
end;
$function$;
revoke all on function public.qx_execution_job_prepare(uuid,text,text,text,text,text,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.qx_execution_job_prepare(uuid,text,text,text,text,text,text,jsonb)
  to service_role;

create or replace function public.qx_execution_job_mark_broadcast(p_job_id uuid,p_worker_id text)
returns boolean language plpgsql security definer set search_path=''
as $function$
declare v_count integer;
begin
  update private.qx_execution_jobs j set broadcast_started_at=pg_catalog.now(),updated_at=pg_catalog.now()
   where j.id=p_job_id and j.status='processing' and j.worker_id=p_worker_id
     and j.locked_until>pg_catalog.now() and j.prepared_at is not null
     and j.tx_signature is not null and j.broadcast_started_at is null
     and exists(select 1 from private.qx_managed_wallet_trading_controls c
       where c.owner_wallet=j.owner_wallet and c.state='running')
     and exists(select 1 from private.qx_trading_authorizations a
       where a.network='solana' and a.wallet=j.owner_wallet and a.status='active'
         and a.updated_at>pg_catalog.now()-interval '120 minutes'
         and a.updated_at=(j.job_data->>'authorizationUpdatedAt')::timestamptz);
  get diagnostics v_count=row_count;
  return v_count=1;
end;
$function$;
revoke all on function public.qx_execution_job_mark_broadcast(uuid,text) from public,anon,authenticated;
grant execute on function public.qx_execution_job_mark_broadcast(uuid,text) to service_role;

create or replace function public.qx_execution_job_finish(
  p_job_id uuid,p_worker_id text,p_status text,p_tx_signature text default null,
  p_failure_code text default null,p_result jsonb default '{}'::jsonb
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_job private.qx_execution_jobs%rowtype;
  v_actual numeric(20,8);
  v_current_position numeric(40,0);
begin
  if p_status is null or p_status not in ('submitted','confirmed','failed')
     or p_worker_id is null or pg_catalog.length(pg_catalog.btrim(p_worker_id)) not between 8 and 128
     or p_result is null or pg_catalog.jsonb_typeof(p_result)<>'object' then
    raise exception 'INVALID_EXECUTION_JOB_RESULT';
  end if;
  if p_status in ('submitted','confirmed') and
    (p_tx_signature is null or pg_catalog.length(p_tx_signature) not between 80 and 100) then
    raise exception 'TX_SIGNATURE_REQUIRED';
  end if;
  if p_status='failed' and
    (p_failure_code is null or pg_catalog.length(pg_catalog.btrim(p_failure_code)) not between 2 and 120) then
    raise exception 'FAILURE_CODE_REQUIRED';
  end if;
  if p_status='confirmed' and (
    (p_result->>'chainVerified') is distinct from 'true'
    or (p_result->>'verifiedTxSignature') is distinct from p_tx_signature
    or (p_result->>'confirmationStatus') not in ('confirmed','finalized')
  ) then raise exception 'CHAIN_CONFIRMATION_EVIDENCE_REQUIRED'; end if;

  update private.qx_execution_jobs set status=p_status,
    failure_code=case when p_status='failed' then pg_catalog.left(p_failure_code,120) else null end,
    result=p_result,
    submitted_at=case when p_status in ('submitted','confirmed') then coalesce(submitted_at,pg_catalog.now()) else submitted_at end,
    chain_confirmation_status=case when p_status='confirmed' then p_result->>'confirmationStatus'
      when p_status='submitted' then 'processed' else 'failed' end,
    signed_tx_ciphertext=case when p_status in ('confirmed','failed') then null else signed_tx_ciphertext end,
    signed_tx_iv=case when p_status in ('confirmed','failed') then null else signed_tx_iv end,
    signed_tx_auth_tag=case when p_status in ('confirmed','failed') then null else signed_tx_auth_tag end,
    signed_tx_key_version=case when p_status in ('confirmed','failed') then null else signed_tx_key_version end,
    worker_id=null,locked_until=null,updated_at=pg_catalog.now()
   where id=p_job_id and status='processing' and worker_id=p_worker_id
     and ((p_status in ('submitted','confirmed') and prepared_at is not null
       and broadcast_started_at is not null and tx_signature=p_tx_signature)
       or (p_status='failed' and broadcast_started_at is null))
   returning * into v_job;
  if not found then raise exception 'JOB_STATE_OR_BROADCAST_GUARD_FAILED'; end if;

  if p_status='confirmed' and v_job.execution_mode='managed_wallet' then
    if (p_result->'feeSettlement'->>'settled') is distinct from 'true'
       or (p_result->'feeSettlement'->>'feeBps') is distinct from '50'
       or (p_result->'feeSettlement'->>'feeAmount') is distinct from v_job.prepare_metadata->>'feeAmountLamports'
       or (p_result->'feeSettlement'->>'feeAccount') is distinct from v_job.prepare_metadata->>'feeWallet'
       or (p_result->'feeSettlement'->>'feePayer') is distinct from v_job.prepare_metadata->>'feePayer'
       or (p_result->'feeSettlement'->>'feeMint') is distinct from 'So11111111111111111111111111111111111111112'
       or coalesce(v_job.prepare_metadata->>'actualNotionalUsd','') !~ '^[0-9]+(\.[0-9]{1,8})?$'
       or coalesce(v_job.prepare_metadata->>'maxTradeUsd','') !~ '^[0-9]+(\.[0-9]{1,8})?$'
       or coalesce(v_job.prepare_metadata->>'budgetUsd','') !~ '^[0-9]+(\.[0-9]{1,8})?$' then
      raise exception 'MANAGED_TRADE_FEE_OR_NOTIONAL_PROOF_REQUIRED';
    end if;
    v_actual:=(v_job.prepare_metadata->>'actualNotionalUsd')::numeric;
    if v_actual>(v_job.prepare_metadata->>'maxTradeUsd')::numeric
       or v_actual>(v_job.prepare_metadata->>'budgetUsd')::numeric then
      raise exception 'MANAGED_TRADE_NOTIONAL_EXCEEDS_AUTHORIZATION';
    end if;
    if (p_result->'positionChange'->>'tokenMint') is distinct from v_job.job_data->>'tokenMint'
       or (p_result->'positionChange'->>'side') is distinct from v_job.job_data->>'side'
       or coalesce(p_result->'positionChange'->>'preBalanceRaw','') !~ '^[0-9]{1,40}$'
       or coalesce(p_result->'positionChange'->>'balanceRaw','') !~ '^[0-9]{1,40}$'
       or coalesce(p_result->'positionChange'->>'deltaRaw','') !~ '^-?[1-9][0-9]{0,40}$'
       or (p_result->'positionChange'->>'preBalanceRaw')::numeric
          + (p_result->'positionChange'->>'deltaRaw')::numeric
          <> (p_result->'positionChange'->>'balanceRaw')::numeric
       or (v_job.job_data->>'side'='buy' and (p_result->'positionChange'->>'deltaRaw')::numeric<=0)
       or (v_job.job_data->>'side'='sell' and (
          (p_result->'positionChange'->>'deltaRaw')::numeric>=0
          or -(p_result->'positionChange'->>'deltaRaw')::numeric
             <> (v_job.job_data->>'amountRaw')::numeric
       )) then
      raise exception 'MANAGED_TRADE_POSITION_BALANCE_PROOF_REQUIRED';
    end if;
    -- Serialize updates even when the token has no position row yet. Reject out-of-order
    -- confirmations instead of allowing an older chain balance to overwrite a newer one.
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(v_job.owner_wallet || ':' || (v_job.job_data->>'tokenMint'),0)
    );
    select amount_raw into v_current_position
      from private.qx_execution_positions
     where owner_wallet=v_job.owner_wallet and token_mint=v_job.job_data->>'tokenMint'
     for update;
    if not found then v_current_position:=0; end if;
    if v_current_position<>(p_result->'positionChange'->>'preBalanceRaw')::numeric then
      raise exception 'MANAGED_TRADE_POSITION_LEDGER_STALE';
    end if;
    insert into private.qx_execution_positions(owner_wallet,token_mint,amount_raw,updated_at)
    values(v_job.owner_wallet,v_job.job_data->>'tokenMint',
      (p_result->'positionChange'->>'balanceRaw')::numeric,pg_catalog.now())
    on conflict(owner_wallet,token_mint) do update
      set amount_raw=excluded.amount_raw,updated_at=pg_catalog.now();

    update private.qx_execution_budget_reservations set status='settled',
      actual_usd=v_actual,updated_at=pg_catalog.now()
     where job_id=v_job.id and status='reserved' and v_actual<=reserved_usd;
    if not found then raise exception 'MANAGED_TRADE_BUDGET_RESERVATION_MISSING_OR_EXCEEDED'; end if;
  elsif p_status='failed' then
    update private.qx_execution_budget_reservations set status='released',updated_at=pg_catalog.now()
     where job_id=v_job.id and status='reserved';
  end if;

  insert into private.qx_execution_events(owner_wallet,event_type,network,tx_signature,details)
  values(v_job.owner_wallet,case when p_status='submitted' then 'trade_submitted'
    when p_status='confirmed' then 'trade_confirmed' else 'trade_failed' end,
    v_job.network,v_job.tx_signature,pg_catalog.jsonb_build_object(
      'jobId',v_job.id,'failureCode',v_job.failure_code,'result',v_job.result,
      'broadcastStartedAt',v_job.broadcast_started_at));
  return pg_catalog.jsonb_build_object('id',v_job.id,'status',v_job.status,
    'txSignature',v_job.tx_signature,'submittedAt',v_job.submitted_at);
end;
$function$;
revoke all on function public.qx_execution_job_finish(uuid,text,text,text,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.qx_execution_job_finish(uuid,text,text,text,text,jsonb) to service_role;

create or replace function public.qx_execution_job_list_reconciliation(
  p_limit integer default 25,p_networks text[] default array['solana']::text[]
) returns setof jsonb language plpgsql security definer set search_path=''
as $function$
begin
  if p_limit is null or p_limit not between 1 and 100
     or p_networks is null or pg_catalog.cardinality(p_networks)<1
     or exists(select 1 from pg_catalog.unnest(p_networks) n where n<>'solana') then
    raise exception 'INVALID_RECONCILIATION_LIMIT';
  end if;
  return query select pg_catalog.jsonb_build_object(
    'id',j.id,'ownerWallet',j.owner_wallet,'network',j.network,
    'executionMode',j.execution_mode,'txSignature',j.tx_signature,'status',j.status,
    'prepareMetadata',j.prepare_metadata,'createdAt',j.created_at,
    'broadcastStartedAt',j.broadcast_started_at,
    'tokenMint',j.job_data->>'tokenMint','side',j.job_data->>'side',
    'amountRaw',j.job_data->>'amountRaw','notionalUsd',j.job_data->>'notionalUsd',
    'maxTradeUsd',j.job_data->>'maxTradeUsd','budgetUsd',j.job_data->>'budgetUsd'
  ) from private.qx_execution_jobs j
   where j.status in ('submitted','needs_reconciliation')
     and j.tx_signature is not null and j.prepared_at is not null
     and j.broadcast_started_at is not null and j.network=any(p_networks)
   order by j.updated_at asc limit p_limit;
end;
$function$;
revoke all on function public.qx_execution_job_list_reconciliation(integer,text[]) from public,anon,authenticated;
grant execute on function public.qx_execution_job_list_reconciliation(integer,text[]) to service_role;

create or replace function public.qx_execution_job_reconcile(
  p_job_id uuid,p_worker_id text,p_resolution text,p_chain_confirmation_status text,
  p_result jsonb default '{}'::jsonb
) returns boolean language plpgsql security definer set search_path=''
as $function$
declare
  v_job private.qx_execution_jobs%rowtype;
  v_actual numeric(20,8);
  v_current_position numeric(40,0);
begin
  if p_job_id is null or p_worker_id is null
     or pg_catalog.length(pg_catalog.btrim(p_worker_id)) not between 8 and 128
     or p_resolution is null or p_resolution not in ('confirmed','failed')
     or p_chain_confirmation_status is null
     or p_chain_confirmation_status not in ('confirmed','finalized','failed')
     or p_result is null or pg_catalog.jsonb_typeof(p_result)<>'object'
     or (p_result->>'chainVerified') is distinct from 'true'
     or (p_result->>'verifiedTxSignature') is null
     or (p_resolution='confirmed' and p_chain_confirmation_status not in ('confirmed','finalized'))
     or (p_resolution='failed' and p_chain_confirmation_status<>'failed') then
    raise exception 'INVALID_RECONCILIATION';
  end if;
  update private.qx_execution_jobs set status=p_resolution,
    chain_confirmation_status=p_chain_confirmation_status,worker_id=null,locked_until=null,
    failure_code=case when p_resolution='failed' then 'ONCHAIN_TRANSACTION_FAILED' else null end,
    signed_tx_ciphertext=null,signed_tx_iv=null,signed_tx_auth_tag=null,signed_tx_key_version=null,
    result=coalesce(result,'{}'::jsonb)||p_result||
      pg_catalog.jsonb_build_object('reconciledAt',pg_catalog.now(),'reconciledBy',p_worker_id),
    last_reconciled_at=pg_catalog.now(),updated_at=pg_catalog.now()
   where id=p_job_id and status in ('submitted','needs_reconciliation')
     and tx_signature=p_result->>'verifiedTxSignature'
     and prepared_at is not null and broadcast_started_at is not null
   returning * into v_job;
  if not found then return false; end if;

  if v_job.execution_mode='managed_wallet' and p_resolution='confirmed' then
    if (p_result->'feeSettlement'->>'settled') is distinct from 'true'
       or (p_result->'feeSettlement'->>'feeBps') is distinct from '50'
       or (p_result->'feeSettlement'->>'feeAmount') is distinct from v_job.prepare_metadata->>'feeAmountLamports'
       or (p_result->'feeSettlement'->>'feeAccount') is distinct from v_job.prepare_metadata->>'feeWallet'
       or (p_result->'feeSettlement'->>'feePayer') is distinct from v_job.prepare_metadata->>'feePayer'
       or (p_result->'feeSettlement'->>'feeMint') is distinct from 'So11111111111111111111111111111111111111112'
       or coalesce(v_job.prepare_metadata->>'actualNotionalUsd','') !~ '^[0-9]+(\.[0-9]{1,8})?$'
       or coalesce(v_job.prepare_metadata->>'maxTradeUsd','') !~ '^[0-9]+(\.[0-9]{1,8})?$'
       or coalesce(v_job.prepare_metadata->>'budgetUsd','') !~ '^[0-9]+(\.[0-9]{1,8})?$' then
      raise exception 'MANAGED_TRADE_FEE_OR_NOTIONAL_PROOF_REQUIRED';
    end if;
    v_actual:=(v_job.prepare_metadata->>'actualNotionalUsd')::numeric;
    if v_actual>(v_job.prepare_metadata->>'maxTradeUsd')::numeric
       or v_actual>(v_job.prepare_metadata->>'budgetUsd')::numeric then
      raise exception 'MANAGED_TRADE_NOTIONAL_EXCEEDS_AUTHORIZATION';
    end if;
    if (p_result->'positionChange'->>'tokenMint') is distinct from v_job.job_data->>'tokenMint'
       or (p_result->'positionChange'->>'side') is distinct from v_job.job_data->>'side'
       or coalesce(p_result->'positionChange'->>'preBalanceRaw','') !~ '^[0-9]{1,40}$'
       or coalesce(p_result->'positionChange'->>'balanceRaw','') !~ '^[0-9]{1,40}$'
       or coalesce(p_result->'positionChange'->>'deltaRaw','') !~ '^-?[1-9][0-9]{0,40}$'
       or (p_result->'positionChange'->>'preBalanceRaw')::numeric
          + (p_result->'positionChange'->>'deltaRaw')::numeric
          <> (p_result->'positionChange'->>'balanceRaw')::numeric
       or (v_job.job_data->>'side'='buy' and (p_result->'positionChange'->>'deltaRaw')::numeric<=0)
       or (v_job.job_data->>'side'='sell' and (
          (p_result->'positionChange'->>'deltaRaw')::numeric>=0
          or -(p_result->'positionChange'->>'deltaRaw')::numeric
             <> (v_job.job_data->>'amountRaw')::numeric
       )) then
      raise exception 'MANAGED_TRADE_POSITION_BALANCE_PROOF_REQUIRED';
    end if;
    -- Serialize updates even when the token has no position row yet. Reject out-of-order
    -- confirmations instead of allowing an older chain balance to overwrite a newer one.
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(v_job.owner_wallet || ':' || (v_job.job_data->>'tokenMint'),0)
    );
    select amount_raw into v_current_position
      from private.qx_execution_positions
     where owner_wallet=v_job.owner_wallet and token_mint=v_job.job_data->>'tokenMint'
     for update;
    if not found then v_current_position:=0; end if;
    if v_current_position<>(p_result->'positionChange'->>'preBalanceRaw')::numeric then
      raise exception 'MANAGED_TRADE_POSITION_LEDGER_STALE';
    end if;
    insert into private.qx_execution_positions(owner_wallet,token_mint,amount_raw,updated_at)
    values(v_job.owner_wallet,v_job.job_data->>'tokenMint',
      (p_result->'positionChange'->>'balanceRaw')::numeric,pg_catalog.now())
    on conflict(owner_wallet,token_mint) do update
      set amount_raw=excluded.amount_raw,updated_at=pg_catalog.now();

    update private.qx_execution_budget_reservations set status='settled',
      actual_usd=v_actual,updated_at=pg_catalog.now()
     where job_id=v_job.id and status='reserved' and v_actual<=reserved_usd;
    if not found then raise exception 'MANAGED_TRADE_BUDGET_RESERVATION_MISSING_OR_EXCEEDED'; end if;
  elsif p_resolution='failed' then
    update private.qx_execution_budget_reservations set status='released',updated_at=pg_catalog.now()
     where job_id=v_job.id and status='reserved';
  end if;

  insert into private.qx_execution_events(owner_wallet,event_type,network,tx_signature,details)
  values(v_job.owner_wallet,case when p_resolution='confirmed' then 'trade_reconciled_confirmed'
    else 'trade_reconciled_failed' end,v_job.network,v_job.tx_signature,p_result);
  return true;
end;
$function$;
revoke all on function public.qx_execution_job_reconcile(uuid,text,text,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.qx_execution_job_reconcile(uuid,text,text,text,jsonb) to service_role;

commit;
