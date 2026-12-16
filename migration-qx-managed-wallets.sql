-- QX managed Solana wallet registry (proposal; review before applying).
-- Stores provider references and public addresses only. No API credentials or private keys.
-- Browser roles have no access; authenticated ownership is enforced by server-side
-- queries using the verified auth.users id.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.qx_managed_wallets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  network text not null default 'solana' check (network = 'solana'),
  signer_provider text not null default 'turnkey' check (signer_provider = 'turnkey'),
  turnkey_wallet_id text not null check (length(btrim(turnkey_wallet_id)) between 1 and 200),
  turnkey_account_id text,
  public_address text not null unique
    check (public_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  status text not null default 'provisioning'
    check (status in ('provisioning','active','disabled','recovery_required')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, network),
  unique (signer_provider, turnkey_wallet_id, public_address)
);

comment on table private.qx_managed_wallets is
  'Server-only registry mapping one managed Solana wallet to each QX user. Contains references and public address only; never credentials or private keys.';
comment on column private.qx_managed_wallets.turnkey_wallet_id is
  'Turnkey wallet identifier; not an API credential or signing secret.';
comment on column private.qx_managed_wallets.turnkey_account_id is
  'Optional Turnkey account identifier for audit and reconciliation.';
comment on column private.qx_managed_wallets.public_address is
  'Public Solana address used as signWith and on-chain transaction destination.';

alter table private.qx_managed_wallets enable row level security;
revoke all on table private.qx_managed_wallets from public, anon, authenticated;
grant select, insert, update on table private.qx_managed_wallets to service_role;

create index if not exists qx_managed_wallets_user_status_idx
  on private.qx_managed_wallets(user_id, status);

commit;
