-- QX managed Solana wallet registry (proposal; review before applying).
-- Stores Turnkey references and public addresses only. No API credentials or private keys.
-- Ownership is keyed by the verified Phantom address used by the current app auth flow.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.qx_managed_wallets (
  id uuid primary key default gen_random_uuid(),
  owner_wallet text not null
    check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  network text not null default 'solana' check (network = 'solana'),
  signer_provider text not null default 'turnkey' check (signer_provider = 'turnkey'),
  turnkey_wallet_id text not null
    check (length(btrim(turnkey_wallet_id)) between 1 and 200),
  turnkey_account_id text,
  public_address text not null unique
    check (public_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  status text not null default 'provisioning'
    check (status in ('provisioning','active','disabled','recovery_required')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_wallet, network),
  unique (signer_provider, turnkey_wallet_id, public_address)
);

comment on table private.qx_managed_wallets is
  'Server-only mapping from a verified owner Phantom address to one QX-managed Solana wallet. References and public addresses only.';
comment on column private.qx_managed_wallets.turnkey_wallet_id is
  'Turnkey wallet identifier; not an API credential or signing secret.';
comment on column private.qx_managed_wallets.turnkey_account_id is
  'Optional Turnkey account identifier for audit and reconciliation.';
comment on column private.qx_managed_wallets.public_address is
  'Public Solana address used as Turnkey signWith and on-chain transaction source.';

alter table private.qx_managed_wallets enable row level security;
revoke all on table private.qx_managed_wallets from public, anon, authenticated;
grant select, insert, update on table private.qx_managed_wallets to service_role;

create index if not exists qx_managed_wallets_owner_status_idx
  on private.qx_managed_wallets(owner_wallet, status);

create or replace function public.qx_managed_wallet_get_for_execution(
  p_owner_wallet text, p_network text default 'solana'
) returns setof jsonb
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_network is distinct from 'solana' then
    raise exception 'INVALID_MANAGED_WALLET_LOOKUP';
  end if;

  return query
  select pg_catalog.jsonb_build_object(
    'owner_wallet', w.owner_wallet,
    'network', w.network,
    'signer_provider', w.signer_provider,
    'turnkey_wallet_id', w.turnkey_wallet_id,
    'turnkey_account_id', w.turnkey_account_id,
    'public_address', w.public_address,
    'status', w.status
  )
  from private.qx_managed_wallets w
  where w.owner_wallet = p_owner_wallet
    and w.network = p_network
    and w.status = 'active'
  limit 2;
end;
$function$;

revoke all on function public.qx_managed_wallet_get_for_execution(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_get_for_execution(text,text)
  to service_role;

commit;
