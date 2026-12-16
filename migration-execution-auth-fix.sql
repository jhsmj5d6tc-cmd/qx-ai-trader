-- Applied to Supabase project gyzkoaiwxvrrbnstebhb on 2026-12-16.
-- Fixes execution authorization lookup: the user's signed authorization belongs
-- to the external wallet encoded in user_id (solana:<wallet>), not the separate
-- Turnkey execution wallet stored in qx_execution_sessions.wallet_address.

create or replace function public.qx_execution_job_enqueue(
  p_session_id uuid,
  p_user_id text,
  p_side text,
  p_token_mint text,
  p_unsigned_transaction text,
  p_idempotency_key text,
  p_notional_usd numeric
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_session private.qx_execution_sessions%rowtype;
  v_auth private.qx_trading_authorizations%rowtype;
  v_job private.qx_execution_jobs%rowtype;
  v_authorization_wallet text;
begin
  if p_session_id is null
    or p_user_id is null
    or pg_catalog.length(pg_catalog.btrim(p_user_id)) not between 8 and 256
    or p_side is null
    or p_side not in ('buy','sell')
    or p_token_mint is null
    or pg_catalog.length(pg_catalog.btrim(p_token_mint)) not between 32 and 64
    or p_unsigned_transaction is null
    or pg_catalog.length(p_unsigned_transaction) not between 32 and 3000000
    or p_unsigned_transaction !~ '^[A-Za-z0-9+/]+={0,2}$'
    or p_idempotency_key is null
    or pg_catalog.length(pg_catalog.btrim(p_idempotency_key)) not between 16 and 128
    or p_notional_usd is null
    or p_notional_usd <= 0 then
    raise exception 'INVALID_EXECUTION_REQUEST';
  end if;

  select * into v_session
  from private.qx_execution_sessions
  where id = p_session_id
    and user_id = pg_catalog.btrim(p_user_id)
    and network = 'solana'
    and status = 'active'
    and (expires_at is null or expires_at > pg_catalog.now())
  for update;

  if not found then
    raise exception 'ACTIVE_EXECUTION_SESSION_REQUIRED';
  end if;

  -- user_id is created server-side as "solana:<external wallet>".
  -- wallet_address is the separate Turnkey execution wallet and must NOT
  -- be used to look up the external wallet's signed trading authorization.
  if pg_catalog.split_part(v_session.user_id, ':', 1) <> 'solana' then
    raise exception 'INVALID_EXECUTION_USER_IDENTITY';
  end if;
  v_authorization_wallet := pg_catalog.split_part(v_session.user_id, ':', 2);
  if v_authorization_wallet is null
    or pg_catalog.length(v_authorization_wallet) not between 32 and 44
    or v_authorization_wallet !~ '^[1-9A-HJ-NP-Za-km-z]+$' then
    raise exception 'INVALID_EXECUTION_AUTHORIZATION_WALLET';
  end if;

  select * into v_auth
  from private.qx_trading_authorizations
  where network = 'solana'
    and wallet = v_authorization_wallet
    and status = 'active'
    and created_at > pg_catalog.now() - interval '120 minutes'
  for update;

  if not found then
    raise exception 'ACTIVE_TRADING_AUTHORIZATION_REQUIRED';
  end if;

  if p_notional_usd > v_auth.max_trade_usd
    or p_notional_usd > v_auth.budget_usd then
    raise exception 'TRADE_EXCEEDS_AUTHORIZED_LIMIT';
  end if;

  insert into private.qx_execution_jobs(
    session_id, user_id, network, side, token_mint,
    unsigned_transaction, idempotency_key
  )
  values (
    v_session.id, v_session.user_id, v_session.network, p_side,
    pg_catalog.btrim(p_token_mint), p_unsigned_transaction,
    pg_catalog.btrim(p_idempotency_key)
  )
  on conflict(user_id, idempotency_key) do nothing
  returning * into v_job;

  if not found then
    select * into v_job
    from private.qx_execution_jobs
    where user_id = p_user_id
      and idempotency_key = p_idempotency_key;
    return pg_catalog.jsonb_build_object(
      'created', false, 'id', v_job.id, 'status', v_job.status
    );
  end if;

  insert into private.qx_execution_events(session_id, event_type, network, details)
  values (
    v_session.id, 'trade_queued', v_session.network,
    pg_catalog.jsonb_build_object(
      'jobId', v_job.id,
      'side', v_job.side,
      'tokenMint', v_job.token_mint,
      'notionalUsd', p_notional_usd
    )
  );

  return pg_catalog.jsonb_build_object(
    'created', true, 'id', v_job.id, 'status', v_job.status
  );
end;
$function$;
