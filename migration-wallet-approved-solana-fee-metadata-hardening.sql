-- Tighten all-or-none fee metadata checks and reject a NULL fee rate.
begin;

alter table private.qx_solana_wallet_orders
  drop constraint if exists qx_solana_wallet_orders_fee_metadata_complete;

alter table private.qx_solana_wallet_orders
  add constraint qx_solana_wallet_orders_fee_metadata_complete
  check (
    (fee_account is null and fee_mint is null and fee_base_amount is null and fee_bps is null)
    or
    (fee_account is not null and fee_mint is not null
     and fee_base_amount is not null and fee_bps is not null
     and fee_account ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     and fee_mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
     and fee_base_amount ~ '^[1-9][0-9]{0,39}$'
     and fee_bps = 50)
  );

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

commit;
