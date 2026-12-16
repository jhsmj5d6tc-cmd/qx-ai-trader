-- QX managed Solana wallets and Phantom-funded deposits.
-- Apply only after review in the intended Supabase project. No secrets are stored here.
begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.qx_managed_wallets (
  id uuid primary key default gen_random_uuid(),
  owner_wallet text not null check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  network text not null default 'solana' check (network = 'solana'),
  signer_provider text not null default 'turnkey' check (signer_provider = 'turnkey'),
  turnkey_wallet_id text not null check (length(btrim(turnkey_wallet_id)) between 1 and 200),
  turnkey_account_id text,
  public_address text not null unique check (public_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  status text not null default 'active' check (status in ('provisioning','active','disabled','recovery_required')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(owner_wallet, network),
  unique(signer_provider, turnkey_wallet_id)
);

create table if not exists private.qx_managed_wallet_provisioning (
  owner_wallet text primary key check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  wallet_name text not null unique check (length(btrim(wallet_name)) between 1 and 80),
  status text not null default 'creating' check (status in ('creating','uncertain','active')),
  turnkey_wallet_id text,
  public_address text,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists private.qx_managed_wallet_funding (
  request_id uuid primary key,
  owner_wallet text not null check (owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  sender_wallet text not null check (sender_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  recipient_wallet text not null check (recipient_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  amount_lamports numeric(30,0) not null check (amount_lamports > 0),
  status text not null default 'pending' check (status in ('pending','confirmed','expired')),
  tx_signature text unique,
  confirmed_slot bigint,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (owner_wallet = sender_wallet)
);

alter table private.qx_managed_wallets enable row level security;
alter table private.qx_managed_wallet_provisioning enable row level security;
alter table private.qx_managed_wallet_funding enable row level security;
revoke all on all tables in schema private from public, anon, authenticated, service_role;
grant select, insert, update on private.qx_managed_wallets to service_role;
grant select, insert, update on private.qx_managed_wallet_provisioning to service_role;
grant select, insert, update on private.qx_managed_wallet_funding to service_role;

create or replace function public.qx_managed_wallet_provision_claim(p_owner_wallet text, p_wallet_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_wallet private.qx_managed_wallets%rowtype; v_claim private.qx_managed_wallet_provisioning%rowtype;
begin
  if p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' or p_wallet_name is null
     or length(btrim(p_wallet_name)) not between 1 and 80 then raise exception 'INVALID_MANAGED_WALLET_PROVISION_CLAIM'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));
  select * into v_wallet from private.qx_managed_wallets where owner_wallet=p_owner_wallet and network='solana' and status='active';
  if found then return jsonb_build_object('status','active','ownerWallet',v_wallet.owner_wallet,'address',v_wallet.public_address,'walletId',v_wallet.turnkey_wallet_id); end if;
  select * into v_claim from private.qx_managed_wallet_provisioning where owner_wallet=p_owner_wallet for update;
  if found then
    if v_claim.wallet_name <> btrim(p_wallet_name) then raise exception 'MANAGED_WALLET_PROVISION_NAME_MISMATCH'; end if;
    return jsonb_build_object('status',v_claim.status,'ownerWallet',v_claim.owner_wallet,'walletName',v_claim.wallet_name,'walletId',v_claim.turnkey_wallet_id,'address',v_claim.public_address);
  end if;
  insert into private.qx_managed_wallet_provisioning(owner_wallet,wallet_name,status) values(p_owner_wallet,btrim(p_wallet_name),'creating');
  return jsonb_build_object('status','claimed','ownerWallet',p_owner_wallet,'walletName',btrim(p_wallet_name));
end $$;

create or replace function public.qx_managed_wallet_provision_mark_uncertain(p_owner_wallet text,p_error_code text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update private.qx_managed_wallet_provisioning set status='uncertain',
    last_error_code=left(coalesce(p_error_code,'TURNKEY_CREATE_OUTCOME_UNKNOWN'),120), updated_at=now()
  where owner_wallet=p_owner_wallet and status='creating';
  return found;
end $$;

create or replace function public.qx_managed_wallet_register(p_owner_wallet text,p_turnkey_wallet_id text,p_turnkey_account_id text,p_public_address text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v private.qx_managed_wallets%rowtype;
begin
  if p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' or p_public_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_turnkey_wallet_id is null or length(btrim(p_turnkey_wallet_id)) not between 1 and 200 then raise exception 'INVALID_MANAGED_WALLET_REGISTRATION'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner_wallet));
  select * into v from private.qx_managed_wallets where owner_wallet=p_owner_wallet and network='solana' for update;
  if found then
    if v.turnkey_wallet_id <> btrim(p_turnkey_wallet_id) or v.public_address <> p_public_address
       or coalesce(v.turnkey_account_id,'') <> coalesce(p_turnkey_account_id,'') then raise exception 'MANAGED_WALLET_ALREADY_BOUND_TO_DIFFERENT_TURNKEY_WALLET'; end if;
    update private.qx_managed_wallets set status='active',updated_at=now() where id=v.id returning * into v;
  else
    insert into private.qx_managed_wallets(owner_wallet,turnkey_wallet_id,turnkey_account_id,public_address,status)
    values(p_owner_wallet,btrim(p_turnkey_wallet_id),p_turnkey_account_id,p_public_address,'active') returning * into v;
  end if;
  update private.qx_managed_wallet_provisioning set status='active',turnkey_wallet_id=v.turnkey_wallet_id,public_address=v.public_address,last_error_code=null,updated_at=now()
  where owner_wallet=p_owner_wallet;
  return jsonb_build_object('ownerWallet',v.owner_wallet,'network',v.network,'provider',v.signer_provider,'walletId',v.turnkey_wallet_id,'accountId',v.turnkey_account_id,'address',v.public_address,'status',v.status);
end $$;

create or replace function public.qx_managed_wallet_get_for_execution(p_owner_wallet text,p_network text default 'solana')
returns setof jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_owner_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' or p_network is distinct from 'solana' then raise exception 'INVALID_MANAGED_WALLET_LOOKUP'; end if;
  return query select jsonb_build_object('owner_wallet',w.owner_wallet,'network',w.network,'signer_provider',w.signer_provider,
    'turnkey_wallet_id',w.turnkey_wallet_id,'turnkey_account_id',w.turnkey_account_id,'public_address',w.public_address,'status',w.status)
  from private.qx_managed_wallets w where w.owner_wallet=p_owner_wallet and w.network=p_network and w.status='active' limit 2;
end $$;

create or replace function public.qx_managed_wallet_funding_create(p_request_id uuid,p_owner_wallet text,p_sender_wallet text,p_amount_lamports numeric,p_expires_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_address text; v_row private.qx_managed_wallet_funding%rowtype;
begin
  if p_request_id is null or p_owner_wallet is null or p_sender_wallet is distinct from p_owner_wallet
     or p_amount_lamports is null or p_amount_lamports <= 0 or p_amount_lamports <> trunc(p_amount_lamports)
     or p_expires_at is null or p_expires_at <= now() or p_expires_at > now()+interval '10 minutes' then raise exception 'INVALID_MANAGED_FUNDING_REQUEST'; end if;
  select public_address into v_address from private.qx_managed_wallets where owner_wallet=p_owner_wallet and network='solana' and status='active';
  if v_address is null then raise exception 'MANAGED_WALLET_NOT_ACTIVE'; end if;
  insert into private.qx_managed_wallet_funding(request_id,owner_wallet,sender_wallet,recipient_wallet,amount_lamports,expires_at)
  values(p_request_id,p_owner_wallet,p_sender_wallet,v_address,p_amount_lamports,p_expires_at) returning * into v_row;
  return jsonb_build_object('requestId',v_row.request_id,'status',v_row.status);
end $$;

create or replace function public.qx_managed_wallet_funding_get(p_request_id uuid,p_owner_wallet text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v private.qx_managed_wallet_funding%rowtype;
begin
  select * into v from private.qx_managed_wallet_funding where request_id=p_request_id and owner_wallet=p_owner_wallet;
  if not found then return null; end if;
  return jsonb_build_object('requestId',v.request_id,'ownerWallet',v.owner_wallet,'senderWallet',v.sender_wallet,'recipientWallet',v.recipient_wallet,
    'amountLamports',v.amount_lamports::text,'status',v.status,'txSignature',v.tx_signature,'confirmedSlot',v.confirmed_slot,'expiresAt',v.expires_at);
end $$;

create or replace function public.qx_managed_wallet_funding_confirm(p_request_id uuid,p_owner_wallet text,p_tx_signature text,p_confirmed_slot bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v private.qx_managed_wallet_funding%rowtype;
begin
  if p_tx_signature is null or length(p_tx_signature) not between 80 and 100 or p_confirmed_slot is null or p_confirmed_slot < 0 then raise exception 'INVALID_MANAGED_FUNDING_CONFIRMATION'; end if;
  select * into v from private.qx_managed_wallet_funding where request_id=p_request_id and owner_wallet=p_owner_wallet for update;
  if not found then raise exception 'MANAGED_WALLET_FUNDING_NOT_FOUND'; end if;
  if v.status='confirmed' then
    if v.tx_signature <> p_tx_signature then raise exception 'MANAGED_WALLET_FUNDING_ALREADY_CONFIRMED'; end if;
    return jsonb_build_object('status','confirmed','txSignature',v.tx_signature,'confirmedSlot',v.confirmed_slot);
  end if;
  if v.status <> 'pending' or v.expires_at < now() then raise exception 'MANAGED_WALLET_FUNDING_EXPIRED'; end if;
  update private.qx_managed_wallet_funding set status='confirmed',tx_signature=p_tx_signature,confirmed_slot=p_confirmed_slot,updated_at=now()
  where request_id=p_request_id returning * into v;
  return jsonb_build_object('status','confirmed','txSignature',v.tx_signature,'confirmedSlot',v.confirmed_slot);
end $$;

revoke all on function public.qx_managed_wallet_provision_claim(text,text) from public,anon,authenticated;
revoke all on function public.qx_managed_wallet_provision_mark_uncertain(text,text) from public,anon,authenticated;
revoke all on function public.qx_managed_wallet_register(text,text,text,text) from public,anon,authenticated;
revoke all on function public.qx_managed_wallet_get_for_execution(text,text) from public,anon,authenticated;
revoke all on function public.qx_managed_wallet_funding_create(uuid,text,text,numeric,timestamptz) from public,anon,authenticated;
revoke all on function public.qx_managed_wallet_funding_get(uuid,text) from public,anon,authenticated;
revoke all on function public.qx_managed_wallet_funding_confirm(uuid,text,text,bigint) from public,anon,authenticated;
grant execute on function public.qx_managed_wallet_provision_claim(text,text) to service_role;
grant execute on function public.qx_managed_wallet_provision_mark_uncertain(text,text) to service_role;
grant execute on function public.qx_managed_wallet_register(text,text,text,text) to service_role;
grant execute on function public.qx_managed_wallet_get_for_execution(text,text) to service_role;
grant execute on function public.qx_managed_wallet_funding_create(uuid,text,text,numeric,timestamptz) to service_role;
grant execute on function public.qx_managed_wallet_funding_get(uuid,text) to service_role;
grant execute on function public.qx_managed_wallet_funding_confirm(uuid,text,text,bigint) to service_role;

commit;
