-- QX AI TRADER: persist and validate Raydium quote metadata for queued execution.
-- Applied to the live Supabase project on 2026-12-16; retain this file for audit/reproducibility.
begin;
alter table private.qx_execution_jobs
  add column if not exists quote_metadata jsonb not null default '{}'::jsonb;

create or replace function public.qx_execution_job_set_quote_metadata(
  p_job_id uuid, p_user_id text, p_quote_metadata jsonb
) returns boolean
language plpgsql security definer set search_path = ''
as $function$
declare v_count integer; v_expiry timestamptz; v_quoted timestamptz;
begin
  if p_job_id is null or p_user_id is null
    or pg_catalog.length(pg_catalog.btrim(p_user_id)) not between 8 and 256
    or p_quote_metadata is null or pg_catalog.jsonb_typeof(p_quote_metadata) <> 'object'
    or p_quote_metadata->>'provider' <> 'raydium'
    or p_quote_metadata->>'cluster' <> 'devnet'
    or p_quote_metadata->>'swapType' <> 'BaseIn'
    or pg_catalog.jsonb_typeof(p_quote_metadata->'routePlan') <> 'array'
    or pg_catalog.jsonb_array_length(p_quote_metadata->'routePlan') not between 1 and 8
    or coalesce(p_quote_metadata->>'wallet','') !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or coalesce(p_quote_metadata->>'inputMint','') !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or coalesce(p_quote_metadata->>'outputMint','') !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    or coalesce(p_quote_metadata->>'inputAmount','') !~ '^[1-9][0-9]{0,29}$'
    or coalesce(p_quote_metadata->>'outputAmount','') !~ '^[1-9][0-9]{0,29}$'
    or coalesce(p_quote_metadata->>'minimumOutputAmount','') !~ '^[1-9][0-9]{0,29}$'
    or coalesce(p_quote_metadata->>'slippageBps','') !~ '^(10|[1-9][0-9]|100)$'
  then raise exception 'INVALID_RAYDIUM_QUOTE_METADATA'; end if;
  begin
    v_expiry := (p_quote_metadata->>'expiresAt')::timestamptz;
    v_quoted := (p_quote_metadata->>'quotedAt')::timestamptz;
  exception when others then raise exception 'INVALID_RAYDIUM_QUOTE_TIMESTAMP'; end;
  if v_expiry <= pg_catalog.now() or v_expiry > pg_catalog.now() + interval '60 seconds'
    or v_quoted > pg_catalog.now() + interval '5 seconds'
    or v_quoted < pg_catalog.now() - interval '35 seconds'
  then raise exception 'RAYDIUM_QUOTE_EXPIRED_OR_STALE'; end if;
  update private.qx_execution_jobs j
    set quote_metadata=p_quote_metadata, updated_at=pg_catalog.now()
    from private.qx_execution_sessions s
   where j.id=p_job_id and j.session_id=s.id
     and j.user_id=pg_catalog.btrim(p_user_id) and s.user_id=j.user_id
     and s.wallet_address=p_quote_metadata->>'wallet'
     and s.network='solana' and s.status='active'
     and (s.expires_at is null or s.expires_at>pg_catalog.now())
     and j.status='queued' and j.quote_metadata='{}'::jsonb;
  get diagnostics v_count=row_count;
  return v_count=1;
end
$function$;
revoke all on function public.qx_execution_job_set_quote_metadata(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_job_set_quote_metadata(uuid,text,jsonb) to service_role;

create or replace function public.qx_execution_job_claim(
  p_worker_id text, p_lease_seconds integer default 120,
  p_networks text[] default array['solana']::text[]
) returns setof jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_job private.qx_execution_jobs%rowtype;
begin
 if p_worker_id is null or pg_catalog.length(pg_catalog.btrim(p_worker_id)) not between 8 and 128
   or p_lease_seconds is null or p_lease_seconds not between 30 and 300
   or p_networks is null or pg_catalog.cardinality(p_networks)=0
   or exists(select 1 from pg_catalog.unnest(p_networks) n where n not in ('solana','bsc'))
 then raise exception 'INVALID_JOB_CLAIM'; end if;
 select j.* into v_job from private.qx_execution_jobs j
 join private.qx_execution_sessions s on s.id=j.session_id
 where j.network=any(p_networks) and s.status='active'
   and (s.expires_at is null or s.expires_at>pg_catalog.now())
   and (j.status='queued' or (j.status='processing' and j.locked_until<pg_catalog.now() and j.broadcast_started_at is null))
 order by j.created_at for update of j skip locked limit 1;
 if not found then return; end if;
 update private.qx_execution_jobs set status='processing',worker_id=p_worker_id,
   locked_until=pg_catalog.now()+pg_catalog.make_interval(secs=>p_lease_seconds),
   tx_signature=null,signed_tx_ciphertext=null,signed_tx_iv=null,signed_tx_auth_tag=null,
   signed_tx_key_version=null,prepared_at=null,broadcast_started_at=null,updated_at=pg_catalog.now()
 where id=v_job.id returning * into v_job;
 return next pg_catalog.jsonb_build_object('id',v_job.id,'sessionId',v_job.session_id,
   'network',v_job.network,'side',v_job.side,'tokenMint',v_job.token_mint,
   'unsignedTransaction',v_job.unsigned_transaction,'quoteMetadata',v_job.quote_metadata);
end
$function$;
commit;
