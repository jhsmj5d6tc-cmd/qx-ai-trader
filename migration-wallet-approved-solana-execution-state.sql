-- Durable, one-time execution state for wallet-approved Jupiter orders.
-- Applied to Supabase project gyzkoaiwxvrrbnstebhb as qx_solana_wallet_execution_state.
-- A claimed transaction is never automatically broadcast twice. Stale in-flight
-- executions transition to unknown and require on-chain reconciliation.
begin;

alter table private.qx_solana_wallet_orders
  add column if not exists execution_state text not null default 'pending'
    check (execution_state in ('pending','processing','succeeded','failed','unknown')),
  add column if not exists signed_tx_hash text,
  add column if not exists signed_tx_signature text,
  add column if not exists execution_result jsonb,
  add column if not exists execution_started_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

create index if not exists qx_solana_wallet_orders_execution_state_idx
  on private.qx_solana_wallet_orders(execution_state, updated_at);

create or replace function public.qx_solana_wallet_order_claim(
  p_request_id text, p_wallet text, p_signed_tx_hash text, p_signature text
) returns jsonb
language plpgsql security invoker set search_path = ''
as $function$
declare v_order private.qx_solana_wallet_orders%rowtype;
begin
  if p_request_id is null or p_wallet is null
     or p_signed_tx_hash is null or p_signed_tx_hash !~ '^[a-f0-9]{64}$'
     or p_signature is null or pg_catalog.length(p_signature) not between 80 and 100 then
    raise exception 'INVALID_SOLANA_WALLET_ORDER_CLAIM';
  end if;

  update private.qx_solana_wallet_orders
     set consumed_at = coalesce(consumed_at, pg_catalog.now()),
         execution_state = 'processing',
         signed_tx_hash = p_signed_tx_hash,
         signed_tx_signature = p_signature,
         execution_started_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
   where request_id = pg_catalog.btrim(p_request_id)
     and wallet = p_wallet
     and expires_at > pg_catalog.now()
     and execution_state = 'pending'
  returning * into v_order;

  if found then
    return pg_catalog.jsonb_build_object('claimed',true,'state',v_order.execution_state,'signature',v_order.signed_tx_signature);
  end if;

  select * into v_order from private.qx_solana_wallet_orders
   where request_id = pg_catalog.btrim(p_request_id) and wallet = p_wallet;
  if not found then return pg_catalog.jsonb_build_object('claimed',false,'state','not_found'); end if;

  if v_order.execution_state = 'processing'
     and v_order.execution_started_at < pg_catalog.now() - interval '60 seconds' then
    update private.qx_solana_wallet_orders
       set execution_state = 'unknown', updated_at = pg_catalog.now()
     where request_id = v_order.request_id and wallet = v_order.wallet
       and execution_state = 'processing';
    return pg_catalog.jsonb_build_object('claimed',false,'state','unknown','signature',v_order.signed_tx_signature);
  end if;

  if v_order.signed_tx_hash is not null and v_order.signed_tx_hash <> p_signed_tx_hash then
    return pg_catalog.jsonb_build_object('claimed',false,'state','signature_mismatch');
  end if;

  return pg_catalog.jsonb_build_object(
    'claimed',false,'state',v_order.execution_state,
    'signature',v_order.signed_tx_signature,'result',v_order.execution_result
  );
end;
$function$;

create or replace function public.qx_solana_wallet_order_finish(
  p_request_id text, p_wallet text, p_signed_tx_hash text, p_state text, p_result jsonb
) returns boolean
language plpgsql security invoker set search_path = ''
as $function$
begin
  if p_state not in ('succeeded','failed','unknown') then raise exception 'INVALID_SOLANA_WALLET_ORDER_FINAL_STATE'; end if;
  update private.qx_solana_wallet_orders
     set execution_state = p_state, execution_result = coalesce(p_result, '{}'::jsonb),
         updated_at = pg_catalog.now()
   where request_id = pg_catalog.btrim(p_request_id) and wallet = p_wallet
     and signed_tx_hash = p_signed_tx_hash and execution_state = 'processing';
  return found;
end;
$function$;

create or replace function public.qx_solana_wallet_order_status(p_request_id text, p_wallet text)
returns jsonb
language plpgsql security invoker set search_path = ''
as $function$
declare v_order private.qx_solana_wallet_orders%rowtype;
begin
  select * into v_order from private.qx_solana_wallet_orders
   where request_id = pg_catalog.btrim(p_request_id) and wallet = p_wallet;
  if not found then return null; end if;
  if v_order.execution_state = 'processing'
     and v_order.execution_started_at < pg_catalog.now() - interval '60 seconds' then
    update private.qx_solana_wallet_orders
       set execution_state = 'unknown', updated_at = pg_catalog.now()
     where request_id = v_order.request_id and wallet = v_order.wallet
       and execution_state = 'processing';
    v_order.execution_state := 'unknown';
  end if;
  return pg_catalog.jsonb_build_object(
    'requestId',v_order.request_id,'state',v_order.execution_state,
    'signature',v_order.signed_tx_signature,'result',v_order.execution_result,'updatedAt',v_order.updated_at
  );
end;
$function$;

revoke all on function public.qx_solana_wallet_order_claim(text,text,text,text) from public,anon,authenticated;
revoke all on function public.qx_solana_wallet_order_finish(text,text,text,text,jsonb) from public,anon,authenticated;
revoke all on function public.qx_solana_wallet_order_status(text,text) from public,anon,authenticated;
grant execute on function public.qx_solana_wallet_order_claim(text,text,text,text) to service_role;
grant execute on function public.qx_solana_wallet_order_finish(text,text,text,text,jsonb) to service_role;
grant execute on function public.qx_solana_wallet_order_status(text,text) to service_role;

commit;
