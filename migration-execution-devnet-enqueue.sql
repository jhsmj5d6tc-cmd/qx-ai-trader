-- Atomic, Devnet-only enqueue with trusted server-built Raydium quote metadata.
-- Applied to live Supabase project gyzkoaiwxvrrbnstebhb on 2026-12-16.
-- Devnet has no reliable USD oracle; 0.01 is only a nominal authorization floor
-- for worthless Devnet test assets. This function must never be used for mainnet.

create or replace function public.qx_execution_job_enqueue_devnet(
  p_session_id uuid,
  p_user_id text,
  p_side text,
  p_token_mint text,
  p_unsigned_transaction text,
  p_idempotency_key text,
  p_quote_metadata jsonb
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_session private.qx_execution_sessions%rowtype;
  v_auth private.qx_trading_authorizations%rowtype;
  v_job private.qx_execution_jobs%rowtype;
  v_wallet text;
  v_expiry timestamptz;
  v_quoted timestamptz;
  v_nominal_devnet_usd numeric := 0.01;
begin
  if p_session_id is null
    or p_user_id is null
    or pg_catalog.length(pg_catalog.btrim(p_user_id)) not between 8 and 256
    or p_side is null
    or p_side not in ('buy','sell')
    or p_token_mint is null
    or p_token_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or p_unsigned_transaction is null
    or pg_catalog.length(p_unsigned_transaction) not between 32 and 3000000
    or p_unsigned_transaction !~ '^[A-Za-z0-9+/]+={0,2}$'
    or p_idempotency_key is null
    or pg_catalog.length(pg_catalog.btrim(p_idempotency_key)) not between 16 and 128
    or p_idempotency_key !~ '^[A-Za-z0-9:_-]{16,128}$'
    or p_quote_metadata is null
    or pg_catalog.jsonb_typeof(p_quote_metadata) <> 'object'
    or p_quote_metadata->>'provider' <> 'raydium'
    or p_quote_metadata->>'cluster' <> 'devnet'
    or p_quote_metadata->>'swapType' <> 'BaseIn'
    or p_quote_metadata->>'wallet' is null
    or p_quote_metadata->>'wallet' !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or p_quote_metadata->>'inputMint' is null
    or p_quote_metadata->>'inputMint' !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or p_quote_metadata->>'outputMint' is null
    or p_quote_metadata->>'outputMint' !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or p_quote_metadata->>'inputMint' = p_quote_metadata->>'outputMint'
    or coalesce(p_quote_metadata->>'inputAmount','') !~ '^[1-9][0-9]{0,29}$'
    or coalesce(p_quote_metadata->>'outputAmount','') !~ '^[1-9][0-9]{0,29}$'
    or coalesce(p_quote_metadata->>'minimumOutputAmount','') !~ '^[1-9][0-9]{0,29}$'
    or coalesce(p_quote_metadata->>'slippageBps','') !~ '^(10|[1-9][0-9]|100)$'
    or pg_catalog.jsonb_typeof(p_quote_metadata->'routePlan') <> 'array'
    or (case when pg_catalog.jsonb_typeof(p_quote_metadata->'routePlan') = 'array'
             then pg_catalog.jsonb_array_length(p_quote_metadata->'routePlan') else -1 end) <> 1
    or coalesce(p_quote_metadata->'routePlan'->0->>'poolId','') !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or p_quote_metadata->'routePlan'->0->>'inputMint' is distinct from p_quote_metadata->>'inputMint'
    or p_quote_metadata->'routePlan'->0->>'outputMint' is distinct from p_quote_metadata->>'outputMint'
    or (p_side = 'buy' and p_quote_metadata->>'outputMint' is distinct from p_token_mint)
    or (p_side = 'sell' and p_quote_metadata->>'inputMint' is distinct from p_token_mint)
  then
    raise exception 'INVALID_DEVNET_EXECUTION_REQUEST';
  end if;

  begin
    v_expiry := (p_quote_metadata->>'expiresAt')::timestamptz;
    v_quoted := (p_quote_metadata->>'quotedAt')::timestamptz;
  exception when others then
    raise exception 'INVALID_DEVNET_QUOTE_TIMESTAMP';
  end;
  if v_expiry <= pg_catalog.now()
    or v_expiry > pg_catalog.now() + interval '60 seconds'
    or v_quoted > pg_catalog.now() + interval '5 seconds'
    or v_quoted < pg_catalog.now() - interval '35 seconds'
  then
    raise exception 'DEVNET_QUOTE_EXPIRED_OR_STALE';
  end if;

  select * into v_session
  from private.qx_execution_sessions
  where id = p_session_id
    and user_id = pg_catalog.btrim(p_user_id)
    and network = 'solana'
    and wallet_address = p_quote_metadata->>'wallet'
    and provider = 'turnkey'
    and status = 'active'
    and (expires_at is null or expires_at > pg_catalog.now())
  for update;
  if not found then raise exception 'ACTIVE_TURNKEY_DEVNET_SESSION_REQUIRED'; end if;

  if pg_catalog.split_part(v_session.user_id,':',1) <> 'solana' then
    raise exception 'INVALID_EXECUTION_USER_IDENTITY';
  end if;
  v_wallet := pg_catalog.split_part(v_session.user_id,':',2);
  if v_wallet is null or v_wallet !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then
    raise exception 'INVALID_EXECUTION_AUTHORIZATION_WALLET';
  end if;

  select * into v_auth
  from private.qx_trading_authorizations
  where network='solana' and wallet=v_wallet and status='active'
    and created_at > pg_catalog.now() - interval '120 minutes'
  for update;
  if not found then raise exception 'ACTIVE_TRADING_AUTHORIZATION_REQUIRED'; end if;
  if v_nominal_devnet_usd > v_auth.max_trade_usd
    or v_nominal_devnet_usd > v_auth.budget_usd then
    raise exception 'TRADE_EXCEEDS_AUTHORIZED_LIMIT';
  end if;

  insert into private.qx_execution_jobs(
    session_id,user_id,network,side,token_mint,unsigned_transaction,idempotency_key,quote_metadata
  )
  values(
    v_session.id,v_session.user_id,'solana',p_side,p_token_mint,
    p_unsigned_transaction,pg_catalog.btrim(p_idempotency_key),p_quote_metadata
  )
  on conflict(user_id,idempotency_key) do nothing
  returning * into v_job;

  if not found then
    select * into v_job from private.qx_execution_jobs
    where user_id=pg_catalog.btrim(p_user_id)
      and idempotency_key=pg_catalog.btrim(p_idempotency_key);
    if v_job.quote_metadata is distinct from p_quote_metadata
      or v_job.token_mint is distinct from p_token_mint
      or v_job.side is distinct from p_side then
      raise exception 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_INTENT';
    end if;
    return pg_catalog.jsonb_build_object('created',false,'id',v_job.id,'status',v_job.status);
  end if;

  insert into private.qx_execution_events(session_id,event_type,network,details)
  values(
    v_session.id,'trade_queued','solana',
    pg_catalog.jsonb_build_object(
      'jobId',v_job.id,'side',v_job.side,'tokenMint',v_job.token_mint,
      'cluster','devnet','nominalDevnetAuthorizationCheckUsd',v_nominal_devnet_usd
    )
  );
  return pg_catalog.jsonb_build_object('created',true,'id',v_job.id,'status',v_job.status);
end
$function$;

revoke all on function public.qx_execution_job_enqueue_devnet(uuid,text,text,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_job_enqueue_devnet(uuid,text,text,text,text,text,jsonb) to service_role;

create index if not exists qx_execution_jobs_session_id_idx
  on private.qx_execution_jobs(session_id);
