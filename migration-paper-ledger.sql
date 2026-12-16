-- QX AI Trader paper ledger: persistent demo-only account state.
-- Apply only to the dedicated QX AI Trader Supabase project.
-- Browser roles receive no table access; RPC execution is service_role-only.
-- The RPC functions run as their migration owner and use an empty search_path.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.qx_paper_accounts (
  network text not null check (network in ('solana','bsc')),
  wallet text not null check (length(wallet) between 20 and 64),
  state jsonb not null,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (network, wallet),
  check (
    jsonb_typeof(state) = 'object'
    and state->>'mode' = 'PAPER'
    and state->>'wallet' = wallet
  )
);


create table if not exists private.qx_paper_engine_leases (
  network text not null check (network in ('solana','bsc')),
  wallet text not null check (length(wallet) between 20 and 64),
  owner_id uuid not null,
  lease_expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (network,wallet)
);

alter table private.qx_paper_engine_leases enable row level security;
revoke all on table private.qx_paper_engine_leases
  from public, anon, authenticated, service_role;

-- One server process owns a wallet's PAPER engine lease at a time.
create or replace function public.qx_paper_engine_acquire(
  p_network text,p_wallet text,p_owner_id uuid,p_ttl_seconds integer
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_acquired boolean := false;
begin
  if p_network is null or p_network not in ('solana','bsc')
     or p_wallet is null or pg_catalog.length(p_wallet) not between 20 and 64
     or p_owner_id is null
     or p_ttl_seconds is null or p_ttl_seconds not between 15 and 300 then
    raise exception 'INVALID_PAPER_ENGINE_LEASE';
  end if;

  insert into private.qx_paper_engine_leases(network,wallet,owner_id,lease_expires_at)
  values(p_network,p_wallet,p_owner_id,pg_catalog.now()+pg_catalog.make_interval(secs=>p_ttl_seconds))
  on conflict(network,wallet) do update
    set owner_id=excluded.owner_id,
        lease_expires_at=excluded.lease_expires_at,
        updated_at=pg_catalog.now()
    where private.qx_paper_engine_leases.lease_expires_at<=pg_catalog.now()
       or private.qx_paper_engine_leases.owner_id=excluded.owner_id
  returning true into v_acquired;

  return coalesce(v_acquired,false);
end;
$function$;

create or replace function public.qx_paper_engine_release(
  p_network text,p_wallet text,p_owner_id uuid
) returns boolean
language plpgsql security definer set search_path=''
as $function$
declare v_row_count integer := 0;
begin
  if p_network is null or p_network not in ('solana','bsc')
     or p_wallet is null or pg_catalog.length(p_wallet) not between 20 and 64
     or p_owner_id is null then
    raise exception 'INVALID_PAPER_ENGINE_LEASE';
  end if;
  delete from private.qx_paper_engine_leases
   where network=p_network and wallet=p_wallet and owner_id=p_owner_id;
  get diagnostics v_row_count = row_count;
  return v_row_count > 0;
end;
$function$;

create or replace function public.qx_paper_enabled_accounts()
returns jsonb
language sql stable security definer set search_path=''
as $function$
  select coalesce(
    pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('network',network,'wallet',wallet)),
    '[]'::jsonb
  )
  from private.qx_paper_accounts
  where state->>'mode'='PAPER'
    and state->>'status'='active'
    and state->>'botEnabled'='true';
$function$;

revoke all on function public.qx_paper_engine_acquire(text,text,uuid,integer)
  from public,anon,authenticated;
revoke all on function public.qx_paper_engine_release(text,text,uuid)
  from public,anon,authenticated;
revoke all on function public.qx_paper_enabled_accounts()
  from public,anon,authenticated;
grant execute on function public.qx_paper_engine_acquire(text,text,uuid,integer)
  to service_role;
grant execute on function public.qx_paper_engine_release(text,text,uuid)
  to service_role;
grant execute on function public.qx_paper_enabled_accounts()
  to service_role;

alter table private.qx_paper_accounts enable row level security;

-- No direct table access for API/browser roles. The SECURITY DEFINER RPC
-- functions below perform the table operations as their owner.
revoke all on table private.qx_paper_accounts
  from public, anon, authenticated, service_role;

create or replace function public.qx_paper_account_load(
  p_network text,
  p_wallet text,
  p_initial_state jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_paper_accounts%rowtype;
begin
  if p_network is null
     or p_network not in ('solana','bsc')
     or p_wallet is null
     or length(p_wallet) < 20
     or length(p_wallet) > 64
     or p_initial_state is null
     or jsonb_typeof(p_initial_state) <> 'object'
     or p_initial_state->>'mode' <> 'PAPER'
     or p_initial_state->>'wallet' <> p_wallet then
    raise exception 'INVALID_PAPER_ACCOUNT';
  end if;

  insert into private.qx_paper_accounts(network, wallet, state)
  values (p_network, p_wallet, p_initial_state)
  on conflict (network, wallet) do nothing;

  select *
    into v_row
    from private.qx_paper_accounts
   where network = p_network
     and wallet = p_wallet;

  return jsonb_build_object('version', v_row.version, 'state', v_row.state);
end;
$function$;

create or replace function public.qx_paper_account_save(
  p_network text,
  p_wallet text,
  p_expected_version bigint,
  p_state jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_version bigint;
begin
  if p_network is null
     or p_network not in ('solana','bsc')
     or p_wallet is null
     or length(p_wallet) < 20
     or length(p_wallet) > 64
     or p_expected_version is null
     or p_expected_version < 1
     or p_state is null
     or jsonb_typeof(p_state) <> 'object'
     or p_state->>'mode' <> 'PAPER'
     or p_state->>'wallet' <> p_wallet then
    raise exception 'INVALID_PAPER_ACCOUNT_UPDATE';
  end if;

  update private.qx_paper_accounts
     set state = p_state,
         version = version + 1,
         updated_at = now()
   where network = p_network
     and wallet = p_wallet
     and version = p_expected_version
  returning version into v_version;

  return jsonb_build_object(
    'saved', v_version is not null,
    'version', v_version
  );
end;
$function$;

revoke all on function public.qx_paper_account_load(text,text,jsonb)
  from public, anon, authenticated;
revoke all on function public.qx_paper_account_save(text,text,bigint,jsonb)
  from public, anon, authenticated;

grant execute on function public.qx_paper_account_load(text,text,jsonb)
  to service_role;
grant execute on function public.qx_paper_account_save(text,text,bigint,jsonb)
  to service_role;

commit;
