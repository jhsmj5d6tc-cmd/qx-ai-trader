-- QX AI Trader: durable, one-time wallet-approved Solana order records.
-- Applied to Supabase project gyzkoaiwxvrrbnstebhb as migration qx_solana_wallet_approved_orders.
-- Orders are server-created, wallet-bound and expire. The database RPC is the
-- single atomic consume boundary so API restarts/multiple instances cannot replay.
begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.qx_solana_wallet_orders (
  request_id text primary key check (length(request_id) between 1 and 200),
  wallet text not null check (length(wallet) between 32 and 44),
  original_transaction text not null check (length(original_transaction) between 1 and 200000),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  check (expires_at > created_at)
);
alter table private.qx_solana_wallet_orders enable row level security;
revoke all on table private.qx_solana_wallet_orders from public, anon, authenticated;
grant select, insert, update, delete on table private.qx_solana_wallet_orders to service_role;
create index if not exists qx_solana_wallet_orders_expiry_idx
  on private.qx_solana_wallet_orders(expires_at) where consumed_at is null;

create or replace function public.qx_solana_wallet_order_create(
  p_request_id text, p_wallet text, p_original_transaction text, p_expires_at timestamptz
) returns boolean
language plpgsql security invoker set search_path = ''
as $function$
begin
  if p_request_id is null or pg_catalog.length(p_request_id) not between 1 and 200
     or p_wallet is null or p_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_original_transaction is null or pg_catalog.length(p_original_transaction) not between 1 and 200000
     or p_expires_at is null or p_expires_at <= pg_catalog.now()
     or p_expires_at > pg_catalog.now() + interval '2 minutes' then
    raise exception 'INVALID_SOLANA_WALLET_ORDER';
  end if;
  -- Keep a short audit window without allowing the pending-order table to grow forever.
  delete from private.qx_solana_wallet_orders
   where expires_at < pg_catalog.now() - interval '1 day';
  insert into private.qx_solana_wallet_orders(request_id,wallet,original_transaction,expires_at)
  values(pg_catalog.btrim(p_request_id),p_wallet,p_original_transaction,p_expires_at);
  return true;
end;
$function$;

create or replace function public.qx_solana_wallet_order_get(
  p_request_id text, p_wallet text
) returns jsonb
language plpgsql security invoker set search_path = ''
as $function$
declare v_order private.qx_solana_wallet_orders%rowtype;
begin
  if p_request_id is null or p_wallet is null then raise exception 'INVALID_SOLANA_WALLET_ORDER_LOOKUP'; end if;
  select * into v_order from private.qx_solana_wallet_orders
   where request_id=pg_catalog.btrim(p_request_id)
     and wallet=p_wallet and consumed_at is null and expires_at > pg_catalog.now();
  if not found then return null; end if;
  return pg_catalog.jsonb_build_object(
    'requestId',v_order.request_id,'wallet',v_order.wallet,
    'originalTransaction',v_order.original_transaction,'expiresAt',v_order.expires_at
  );
end;
$function$;

create or replace function public.qx_solana_wallet_order_consume(
  p_request_id text, p_wallet text
) returns jsonb
language plpgsql security invoker set search_path = ''
as $function$
declare v_order private.qx_solana_wallet_orders%rowtype;
begin
  if p_request_id is null or p_wallet is null then raise exception 'INVALID_SOLANA_WALLET_ORDER_CONSUME'; end if;
  update private.qx_solana_wallet_orders
     set consumed_at=pg_catalog.now()
   where request_id=pg_catalog.btrim(p_request_id)
     and wallet=p_wallet and consumed_at is null and expires_at > pg_catalog.now()
  returning * into v_order;
  if not found then return pg_catalog.jsonb_build_object('consumed',false); end if;
  return pg_catalog.jsonb_build_object('consumed',true,'requestId',v_order.request_id,'wallet',v_order.wallet);
end;
$function$;

revoke all on function public.qx_solana_wallet_order_create(text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.qx_solana_wallet_order_get(text,text) from public,anon,authenticated;
revoke all on function public.qx_solana_wallet_order_consume(text,text) from public,anon,authenticated;
grant execute on function public.qx_solana_wallet_order_create(text,text,text,timestamptz) to service_role;
grant execute on function public.qx_solana_wallet_order_get(text,text) to service_role;
grant execute on function public.qx_solana_wallet_order_consume(text,text) to service_role;

commit;
