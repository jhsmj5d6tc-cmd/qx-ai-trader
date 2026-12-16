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
  unique (signer_provider, turnkey_wallet_id)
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
revoke all on table private.qx_managed_wallets from service_role;
grant select on table private.qx_managed_wallets to service_role;

create index if not exists qx_managed_wallets_owner_status_idx
  on private.qx_managed_wallets(owner_wallet, status);

create table if not exists private.qx_managed_wallet_provisioning (
  owner_wallet text primary key
    check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  update private.qx_managed_wallet_provisioning
     set status = 'active',
         turnkey_wallet_id = v_row.turnkey_wallet_id,
         public_address = v_row.public_address,
         last_error_code = null,
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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


-- One-time native SOL deposits from the verified Phantom wallet into the
-- user's separate QX-managed wallet. On-chain receipt is verified by the API.
create table if not exists private.qx_managed_wallet_funding (
  request_id uuid primary key,
  owner_wallet text not null
    check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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
),
  sender_wallet text not null
    check (sender_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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
),
  recipient_wallet text not null
    check (recipient_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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
),
  amount_lamports text not null
    check (amount_lamports ~ '^[1-9][0-9]{0,19}),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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
),
  status text not null default 'pending'
    check (status in ('pending','confirmed')),
  tx_signature text unique
    check (tx_signature is null or (length(tx_signature) between 80 and 100
      and tx_signature ~ '^[1-9A-HJ-NP-Za-km-z]+),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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
)),
  confirmed_slot bigint,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz
);
alter table private.qx_managed_wallet_funding enable row level security;
revoke all on table private.qx_managed_wallet_funding from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_funding_create(
  p_request_id uuid,
  p_owner_wallet text,
  p_sender_wallet text,
  p_amount_lamports text,
  p_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_recipient text;
begin
  if p_request_id is null
     or p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_sender_wallet is distinct from p_owner_wallet
     or p_amount_lamports is null
     or p_amount_lamports !~ '^[1-9][0-9]{0,19}),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_expires_at is null
     or p_expires_at <= pg_catalog.now()
     or p_expires_at > pg_catalog.now() + interval '10 minutes' then
    raise exception 'INVALID_MANAGED_WALLET_FUNDING_REQUEST';
  end if;

  select public_address into v_recipient
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet
     and network = 'solana'
     and status = 'active';
  if v_recipient is null then raise exception 'MANAGED_WALLET_NOT_ACTIVE'; end if;

  insert into private.qx_managed_wallet_funding(
    request_id, owner_wallet, sender_wallet, recipient_wallet,
    amount_lamports, expires_at
  ) values (
    p_request_id, p_owner_wallet, p_sender_wallet, v_recipient,
    p_amount_lamports, p_expires_at
  );

  return pg_catalog.jsonb_build_object(
    'requestId',p_request_id,
    'ownerWallet',p_owner_wallet,
    'senderWallet',p_sender_wallet,
    'recipientWallet',v_recipient,
    'amountLamports',p_amount_lamports,
    'status','pending',
    'expiresAt',p_expires_at
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_funding_create(uuid,text,text,text,timestamptz)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_funding_create(uuid,text,text,text,timestamptz)
  to service_role;

create or replace function public.qx_managed_wallet_funding_get(
  p_request_id uuid, p_owner_wallet text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallet_funding%rowtype;
begin
  select * into v_row
    from private.qx_managed_wallet_funding
   where request_id = p_request_id
     and owner_wallet = p_owner_wallet;
  if not found then return null; end if;
  return pg_catalog.jsonb_build_object(
    'requestId',v_row.request_id,
    'ownerWallet',v_row.owner_wallet,
    'senderWallet',v_row.sender_wallet,
    'recipientWallet',v_row.recipient_wallet,
    'amountLamports',v_row.amount_lamports,
    'status',v_row.status,
    'txSignature',v_row.tx_signature,
    'confirmedSlot',v_row.confirmed_slot,
    'expiresAt',v_row.expires_at
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_funding_get(uuid,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_funding_get(uuid,text)
  to service_role;

create or replace function public.qx_managed_wallet_funding_confirm(
  p_request_id uuid,
  p_owner_wallet text,
  p_tx_signature text,
  p_confirmed_slot bigint
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallet_funding%rowtype;
begin
  if p_request_id is null
     or p_owner_wallet is null
     or p_tx_signature is null
     or length(p_tx_signature) not between 80 and 100
     or p_tx_signature !~ '^[1-9A-HJ-NP-Za-km-z]+),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_confirmed_slot is null
     or p_confirmed_slot < 0 then
    raise exception 'INVALID_MANAGED_WALLET_FUNDING_CONFIRMATION';
  end if;

  select * into v_row
    from private.qx_managed_wallet_funding
   where request_id = p_request_id
     and owner_wallet = p_owner_wallet
   for update;
  if not found then raise exception 'MANAGED_WALLET_FUNDING_NOT_FOUND'; end if;

  if v_row.status = 'confirmed' then
    if v_row.tx_signature = p_tx_signature and v_row.confirmed_slot = p_confirmed_slot then
      return true;
    end if;
    raise exception 'MANAGED_WALLET_FUNDING_ALREADY_CONFIRMED';
  end if;

  update private.qx_managed_wallet_funding
     set status = 'confirmed',
         tx_signature = p_tx_signature,
         confirmed_slot = p_confirmed_slot,
         confirmed_at = pg_catalog.now()
   where request_id = p_request_id and owner_wallet = p_owner_wallet;
  return true;
end;
$function$;

revoke all on function public.qx_managed_wallet_funding_confirm(uuid,text,text,bigint)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_funding_confirm(uuid,text,text,bigint)
  to service_role;

commit;
),
  wallet_name text not null unique
    check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating'
    check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.qx_managed_wallet_provisioning enable row level security;
revoke all on table private.qx_managed_wallet_provisioning from public, anon, authenticated, service_role;

create or replace function public.qx_managed_wallet_provision_claim(
  p_owner_wallet text, p_wallet_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_provision private.qx_managed_wallet_provisioning%rowtype;
  v_wallet private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}
-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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

     or p_wallet_name is null
     or pg_catalog.length(pg_catalog.btrim(p_wallet_name)) not between 1 and 80 then
    raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_wallet from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana' and status = 'active';
  if found then
    return pg_catalog.jsonb_build_object(
      'status','active','ownerWallet',v_wallet.owner_wallet,
      'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id
    );
  end if;

  select * into v_provision from private.qx_managed_wallet_provisioning
   where owner_wallet = p_owner_wallet for update;
  if found then
    if v_provision.wallet_name <> p_wallet_name then
      raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH';
    end if;
    return pg_catalog.jsonb_build_object(
      'status',v_provision.status,
      'ownerWallet',v_provision.owner_wallet,
      'walletName',v_provision.wallet_name,
      'walletId',v_provision.turnkey_wallet_id,
      'address',v_provision.public_address
    );
  end if;

  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status)
  values (p_owner_wallet,pg_catalog.btrim(p_wallet_name),'creating');
  return pg_catalog.jsonb_build_object(
    'status','claimed','ownerWallet',p_owner_wallet,'walletName',pg_catalog.btrim(p_wallet_name)
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text)
  to service_role;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(
  p_owner_wallet text, p_error_code text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.qx_managed_wallet_provisioning
     set status = 'uncertain',
         last_error_code = pg_catalog.left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120),
         updated_at = pg_catalog.now()
   where owner_wallet = p_owner_wallet and status = 'creating';
  return found;
end;
$function$;

revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text)
  to service_role;


-- Provisioning code calls this only after Turnkey returns a completed create-wallet activity.
-- Existing mappings are idempotent only when every provider identifier matches.
create or replace function public.qx_managed_wallet_register(
  p_owner_wallet text,
  p_turnkey_wallet_id text,
  p_turnkey_account_id text,
  p_public_address text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet is null
     or p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null
     or pg_catalog.length(pg_catalog.btrim(p_turnkey_wallet_id)) not between 1 and 200
     or p_public_address is null
     or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or (p_turnkey_account_id is not null and pg_catalog.length(p_turnkey_account_id) > 200) then
    raise exception 'INVALID_MANAGED_WALLET_REGISTRATION';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));

  select * into v_row
    from private.qx_managed_wallets
   where owner_wallet = p_owner_wallet and network = 'solana'
   for update;

  if found then
    if v_row.signer_provider <> 'turnkey'
       or v_row.turnkey_wallet_id <> pg_catalog.btrim(p_turnkey_wallet_id)
       or v_row.public_address <> p_public_address
       or coalesce(v_row.turnkey_account_id, '') <> coalesce(p_turnkey_account_id, '') then
      raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET';
    end if;
    update private.qx_managed_wallets
       set status = 'active', updated_at = pg_catalog.now()
     where id = v_row.id
     returning * into v_row;
  else
    insert into private.qx_managed_wallets(
      owner_wallet, network, signer_provider, turnkey_wallet_id,
      turnkey_account_id, public_address, status
    ) values (
      p_owner_wallet, 'solana', 'turnkey', pg_catalog.btrim(p_turnkey_wallet_id),
      p_turnkey_account_id, p_public_address, 'active'
    ) returning * into v_row;
  end if;

  return pg_catalog.jsonb_build_object(
    'ownerWallet', v_row.owner_wallet,
    'network', v_row.network,
    'provider', v_row.signer_provider,
    'walletId', v_row.turnkey_wallet_id,
    'accountId', v_row.turnkey_account_id,
    'address', v_row.public_address,
    'status', v_row.status
  );
end;
$function$;

revoke all on function public.qx_managed_wallet_register(text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.qx_managed_wallet_register(text,text,text,text)
  to service_role;

-- Worker-only lookup by the verified owner address carried by the server-created job.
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
