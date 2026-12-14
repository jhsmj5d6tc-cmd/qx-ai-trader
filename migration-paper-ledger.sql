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
