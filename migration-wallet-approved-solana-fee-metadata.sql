-- Durable fee metadata for Jupiter V2 /build wallet-approved orders.
-- Applied to Supabase project gyzkoaiwxvrrbnstebhb as qx_solana_wallet_fee_metadata.
begin;

alter table private.qx_solana_wallet_orders
  add column if not exists fee_account text,
  add column if not exists fee_mint text,
  add column if not exists fee_base_amount text,
  add column if not exists fee_bps integer;

do $constraints$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'qx_solana_wallet_orders_fee_metadata_complete'
      and conrelid = 'private.qx_solana_wallet_orders'::regclass
  ) then
    alter table private.qx_solana_wallet_orders
      add constraint qx_solana_wallet_orders_fee_metadata_complete
      check (
        (fee_account is null and fee_mint is null and fee_base_amount is null and fee_bps is null)
        or
        (fee_account is not null and fee_mint is not null
         and fee_base_amount is not null and fee_bps is not null
         and fee_account ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}         and fee_mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
         and fee_base_amount ~ '^[1-9][0-9]{0,39}$'
         and fee_bps = 50)
      );
  end if;
end;
$constraints$;

create or replace function public.qx_solana_wallet_order_create_fee(
  p_request_id text,
  p_wallet text,
  p_original_transaction text,
  p_expires_at timestamptz,
  p_fee_account text,
  p_fee_mint text,
  p_fee_base_amount text,
  p_fee_bps integer
) returns boolean
language plpgsql security invoker set search_path = ''
as $function$
begin
  if p_request_id is null or pg_catalog.length(p_request_id) not between 1 and 200
     or p_wallet is null or p_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_original_transaction is null or pg_catalog.length(p_original_transaction) not between 1 and 200000
     or p_expires_at is null or p_expires_at <= pg_catalog.now()
     or p_expires_at > pg_catalog.now() + interval '2 minutes'
     or p_fee_account is null or p_fee_account !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_mint is null or p_fee_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_base_amount is null or p_fee_base_amount !~ '^[1-9][0-9]{0,39}$'
     or p_fee_bps is distinct from 50 then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_FEE_METADATA';
  end if;

  delete from private.qx_solana_wallet_orders
   where expires_at < pg_catalog.now() - interval '1 day';

  insert into private.qx_solana_wallet_orders(
    request_id, wallet, original_transaction, expires_at,
    fee_account, fee_mint, fee_base_amount, fee_bps
  ) values (
    pg_catalog.btrim(p_request_id), p_wallet, p_original_transaction, p_expires_at,
    p_fee_account, p_fee_mint, p_fee_base_amount, p_fee_bps
  );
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
  if p_request_id is null or p_wallet is null then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_LOOKUP';
  end if;

  select * into v_order from private.qx_solana_wallet_orders
   where request_id = pg_catalog.btrim(p_request_id)
     and wallet = p_wallet
     and consumed_at is null
     and expires_at > pg_catalog.now();

  if not found then return null; end if;

  return pg_catalog.jsonb_build_object(
    'requestId', v_order.request_id,
    'wallet', v_order.wallet,
    'originalTransaction', v_order.original_transaction,
    'expiresAt', v_order.expires_at,
    'feeAccount', v_order.fee_account,
    'feeMint', v_order.fee_mint,
    'feeBaseAmount', v_order.fee_base_amount,
    'feeBps', v_order.fee_bps
  );
end;
$function$;

revoke all on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  to service_role;

commit;

         and fee_mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
         and fee_base_amount ~ '^[1-9][0-9]{0,39}$'
         and fee_bps = 50)
      );
  end if;
end;
$constraints$;

create or replace function public.qx_solana_wallet_order_create_fee(
  p_request_id text,
  p_wallet text,
  p_original_transaction text,
  p_expires_at timestamptz,
  p_fee_account text,
  p_fee_mint text,
  p_fee_base_amount text,
  p_fee_bps integer
) returns boolean
language plpgsql security invoker set search_path = ''
as $function$
begin
  if p_request_id is null or pg_catalog.length(p_request_id) not between 1 and 200
     or p_wallet is null or p_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_original_transaction is null or pg_catalog.length(p_original_transaction) not between 1 and 200000
     or p_expires_at is null or p_expires_at <= pg_catalog.now()
     or p_expires_at > pg_catalog.now() + interval '2 minutes'
     or p_fee_account is null or p_fee_account !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_mint is null or p_fee_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_base_amount is null or p_fee_base_amount !~ '^[1-9][0-9]{0,39}$'
     or p_fee_bps <> 50 then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_FEE_METADATA';
  end if;

  delete from private.qx_solana_wallet_orders
   where expires_at < pg_catalog.now() - interval '1 day';

  insert into private.qx_solana_wallet_orders(
    request_id, wallet, original_transaction, expires_at,
    fee_account, fee_mint, fee_base_amount, fee_bps
  ) values (
    pg_catalog.btrim(p_request_id), p_wallet, p_original_transaction, p_expires_at,
    p_fee_account, p_fee_mint, p_fee_base_amount, p_fee_bps
  );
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
  if p_request_id is null or p_wallet is null then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_LOOKUP';
  end if;

  select * into v_order from private.qx_solana_wallet_orders
   where request_id = pg_catalog.btrim(p_request_id)
     and wallet = p_wallet
     and consumed_at is null
     and expires_at > pg_catalog.now();

  if not found then return null; end if;

  return pg_catalog.jsonb_build_object(
    'requestId', v_order.request_id,
    'wallet', v_order.wallet,
    'originalTransaction', v_order.original_transaction,
    'expiresAt', v_order.expires_at,
    'feeAccount', v_order.fee_account,
    'feeMint', v_order.fee_mint,
    'feeBaseAmount', v_order.fee_base_amount,
    'feeBps', v_order.fee_bps
  );
end;
$function$;

revoke all on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  to service_role;

commit;

         and fee_mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
         and fee_base_amount ~ '^[1-9][0-9]{0,39}$'
         and fee_bps = 50)
      );
  end if;
end;
$constraints$;

create or replace function public.qx_solana_wallet_order_create_fee(
  p_request_id text,
  p_wallet text,
  p_original_transaction text,
  p_expires_at timestamptz,
  p_fee_account text,
  p_fee_mint text,
  p_fee_base_amount text,
  p_fee_bps integer
) returns boolean
language plpgsql security invoker set search_path = ''
as $function$
begin
  if p_request_id is null or pg_catalog.length(p_request_id) not between 1 and 200
     or p_wallet is null or p_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_original_transaction is null or pg_catalog.length(p_original_transaction) not between 1 and 200000
     or p_expires_at is null or p_expires_at <= pg_catalog.now()
     or p_expires_at > pg_catalog.now() + interval '2 minutes'
     or p_fee_account is null or p_fee_account !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_mint is null or p_fee_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_base_amount is null or p_fee_base_amount !~ '^[1-9][0-9]{0,39}$'
     or p_fee_bps is distinct from 50 then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_FEE_METADATA';
  end if;

  delete from private.qx_solana_wallet_orders
   where expires_at < pg_catalog.now() - interval '1 day';

  insert into private.qx_solana_wallet_orders(
    request_id, wallet, original_transaction, expires_at,
    fee_account, fee_mint, fee_base_amount, fee_bps
  ) values (
    pg_catalog.btrim(p_request_id), p_wallet, p_original_transaction, p_expires_at,
    p_fee_account, p_fee_mint, p_fee_base_amount, p_fee_bps
  );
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
  if p_request_id is null or p_wallet is null then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_LOOKUP';
  end if;

  select * into v_order from private.qx_solana_wallet_orders
   where request_id = pg_catalog.btrim(p_request_id)
     and wallet = p_wallet
     and consumed_at is null
     and expires_at > pg_catalog.now();

  if not found then return null; end if;

  return pg_catalog.jsonb_build_object(
    'requestId', v_order.request_id,
    'wallet', v_order.wallet,
    'originalTransaction', v_order.original_transaction,
    'expiresAt', v_order.expires_at,
    'feeAccount', v_order.fee_account,
    'feeMint', v_order.fee_mint,
    'feeBaseAmount', v_order.fee_base_amount,
    'feeBps', v_order.fee_bps
  );
end;
$function$;

revoke all on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  to service_role;

commit;

         and fee_mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
         and fee_base_amount ~ '^[1-9][0-9]{0,39}$'
         and fee_bps = 50)
      );
  end if;
end;
$constraints$;

create or replace function public.qx_solana_wallet_order_create_fee(
  p_request_id text,
  p_wallet text,
  p_original_transaction text,
  p_expires_at timestamptz,
  p_fee_account text,
  p_fee_mint text,
  p_fee_base_amount text,
  p_fee_bps integer
) returns boolean
language plpgsql security invoker set search_path = ''
as $function$
begin
  if p_request_id is null or pg_catalog.length(p_request_id) not between 1 and 200
     or p_wallet is null or p_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_original_transaction is null or pg_catalog.length(p_original_transaction) not between 1 and 200000
     or p_expires_at is null or p_expires_at <= pg_catalog.now()
     or p_expires_at > pg_catalog.now() + interval '2 minutes'
     or p_fee_account is null or p_fee_account !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_mint is null or p_fee_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     or p_fee_base_amount is null or p_fee_base_amount !~ '^[1-9][0-9]{0,39}$'
     or p_fee_bps <> 50 then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_FEE_METADATA';
  end if;

  delete from private.qx_solana_wallet_orders
   where expires_at < pg_catalog.now() - interval '1 day';

  insert into private.qx_solana_wallet_orders(
    request_id, wallet, original_transaction, expires_at,
    fee_account, fee_mint, fee_base_amount, fee_bps
  ) values (
    pg_catalog.btrim(p_request_id), p_wallet, p_original_transaction, p_expires_at,
    p_fee_account, p_fee_mint, p_fee_base_amount, p_fee_bps
  );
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
  if p_request_id is null or p_wallet is null then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_LOOKUP';
  end if;

  select * into v_order from private.qx_solana_wallet_orders
   where request_id = pg_catalog.btrim(p_request_id)
     and wallet = p_wallet
     and consumed_at is null
     and expires_at > pg_catalog.now();

  if not found then return null; end if;

  return pg_catalog.jsonb_build_object(
    'requestId', v_order.request_id,
    'wallet', v_order.wallet,
    'originalTransaction', v_order.original_transaction,
    'expiresAt', v_order.expires_at,
    'feeAccount', v_order.fee_account,
    'feeMint', v_order.fee_mint,
    'feeBaseAmount', v_order.fee_base_amount,
    'feeBps', v_order.fee_bps
  );
end;
$function$;

revoke all on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.qx_solana_wallet_order_create_fee(text,text,text,timestamptz,text,text,text,integer)
  to service_role;

commit;
