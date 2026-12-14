-- QX AI TRADER: reconciliation queue RPCs.
-- REVIEW ONLY: this file is a proposed migration and has NOT been applied to Supabase.
-- Apply only after reviewing it against the live schema and taking a database backup.

create or replace function public.qx_execution_job_list_reconciliation(p_limit integer default 25)
returns setof jsonb
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_limit is null or p_limit not between 1 and 100 then
    raise exception 'INVALID_RECONCILIATION_LIMIT';
  end if;
  return query
  select pg_catalog.jsonb_build_object(
    'id', j.id,
    'sessionId', j.session_id,
    'network', j.network,
    'txSignature', j.tx_signature,
    'status', j.status,
    'createdAt', j.created_at,
    'broadcastStartedAt', j.broadcast_started_at
  )
  from private.qx_execution_jobs j
  where j.status in ('submitted','needs_reconciliation')
    and j.tx_signature is not null
    and j.prepared_at is not null
    and j.broadcast_started_at is not null
  order by j.updated_at asc
  limit p_limit;
end;
$function$;
revoke all on function public.qx_execution_job_list_reconciliation(integer) from public, anon, authenticated;
grant execute on function public.qx_execution_job_list_reconciliation(integer) to service_role;

create or replace function public.qx_execution_job_reconcile(
 p_job_id uuid, p_worker_id text, p_resolution text,
 p_chain_confirmation_status text, p_result jsonb default '{}'::jsonb
) returns boolean
language plpgsql security definer set search_path = ''
as $function$
declare v_updated integer;
begin
 if p_worker_id is null
    or pg_catalog.length(pg_catalog.btrim(p_worker_id)) < 8
    or pg_catalog.length(pg_catalog.btrim(p_worker_id)) > 128
    or p_resolution not in ('confirmed','failed')
    or p_chain_confirmation_status not in ('confirmed','finalized','failed')
    or pg_catalog.jsonb_typeof(coalesce(p_result,'{}'::jsonb)) <> 'object'
    or (p_resolution='confirmed' and p_chain_confirmation_status not in ('confirmed','finalized'))
    or (p_resolution='failed' and p_chain_confirmation_status <> 'failed')
    or (p_result->>'chainVerified') is distinct from 'true' then
   raise exception 'INVALID_RECONCILIATION';
 end if;
 update private.qx_execution_jobs j
    set status=p_resolution,
        chain_confirmation_status=p_chain_confirmation_status,
        worker_id=null,
        locked_until=null,
        failure_code=case when p_resolution='failed' then 'ONCHAIN_TRANSACTION_FAILED' else null end,
        signed_tx_ciphertext=null,
        signed_tx_iv=null,
        signed_tx_auth_tag=null,
        signed_tx_key_version=null,
        result=coalesce(j.result,'{}'::jsonb) || p_result ||
          pg_catalog.jsonb_build_object('reconciled_at',pg_catalog.now(),'reconciled_by',p_worker_id),
        last_reconciled_at=pg_catalog.now(),
        updated_at=pg_catalog.now()
  where j.id=p_job_id
    and j.status in ('submitted','needs_reconciliation')
    and j.tx_signature is not null
    and j.prepared_at is not null
    and j.broadcast_started_at is not null
    and (p_result->>'verifiedTxSignature') is not distinct from j.tx_signature;
 get diagnostics v_updated = row_count;
 return v_updated = 1;
end;
$function$;
revoke all on function public.qx_execution_job_reconcile(uuid,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_job_reconcile(uuid,text,text,text,jsonb) to service_role;


-- Replace weak session activation/revocation RPC signatures with verified-proof variants.
drop function if exists public.qx_execution_session_activate(uuid,text,text);
drop function if exists public.qx_execution_session_confirm_revoked(uuid,text);

create function public.qx_execution_session_activate(
 p_session_id uuid, p_authorization_tx text, p_onchain_session_id text, p_chain_verification jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_row private.qx_execution_sessions%rowtype;
begin
  if p_authorization_tx is null or pg_catalog.length(pg_catalog.btrim(p_authorization_tx)) not between 16 and 200
     or p_onchain_session_id is null or pg_catalog.length(pg_catalog.btrim(p_onchain_session_id)) not between 1 and 200
     or pg_catalog.jsonb_typeof(p_chain_verification) <> 'object'
     or (p_chain_verification->>'chainVerified') is distinct from 'true'
     or (p_chain_verification->>'verifiedTxSignature') is distinct from pg_catalog.btrim(p_authorization_tx)
     or (p_chain_verification->>'confirmationStatus') not in ('confirmed','finalized')
     or (p_chain_verification->>'confirmationStatus') is null then
    raise exception 'ONCHAIN_AUTHORIZATION_PROOF_REQUIRED';
  end if;
  select * into v_row from private.qx_execution_sessions
   where id=p_session_id and status='pending'
     and (expires_at is null or expires_at > pg_catalog.now()) for update;
  if not found then raise exception 'SESSION_NOT_PENDING_OR_EXPIRED'; end if;
  if (p_chain_verification->>'network') is distinct from v_row.network then raise exception 'AUTHORIZATION_NETWORK_MISMATCH'; end if;
  if v_row.network='bsc' and (p_chain_verification->>'chainId') is distinct from '56' then raise exception 'AUTHORIZATION_CHAIN_ID_MISMATCH'; end if;
  if v_row.authorization_tx is not null and v_row.authorization_tx <> pg_catalog.btrim(p_authorization_tx) then raise exception 'AUTHORIZATION_TX_MISMATCH'; end if;
  if v_row.onchain_session_id is not null and v_row.onchain_session_id <> pg_catalog.btrim(p_onchain_session_id) then raise exception 'ONCHAIN_SESSION_ID_MISMATCH'; end if;
  update private.qx_execution_sessions set status='active',authorization_tx=pg_catalog.btrim(p_authorization_tx),
    onchain_session_id=pg_catalog.btrim(p_onchain_session_id),updated_at=pg_catalog.now()
    where id=p_session_id returning * into v_row;
  insert into private.qx_execution_events(session_id,event_type,network,tx_signature,details)
  values(v_row.id,'authorized',v_row.network,p_authorization_tx,
    pg_catalog.jsonb_build_object('provider',v_row.provider,'status','active','expiresAt',v_row.expires_at,
      'onchainSessionId',v_row.onchain_session_id,'authorizationTx',v_row.authorization_tx,'chainVerification',p_chain_verification));
  return pg_catalog.jsonb_build_object('id',v_row.id,'network',v_row.network,'status','active',
    'expiresAt',v_row.expires_at,'onchainSessionId',v_row.onchain_session_id);
end;
$function$;
revoke all on function public.qx_execution_session_activate(uuid,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_session_activate(uuid,text,text,jsonb) to service_role;

create function public.qx_execution_session_confirm_revoked(
 p_session_id uuid, p_revocation_tx text, p_chain_verification jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_row private.qx_execution_sessions%rowtype;
begin
  if p_revocation_tx is null or pg_catalog.length(pg_catalog.btrim(p_revocation_tx)) not between 16 and 200
     or pg_catalog.jsonb_typeof(p_chain_verification) <> 'object'
     or (p_chain_verification->>'chainVerified') is distinct from 'true'
     or (p_chain_verification->>'verifiedTxSignature') is distinct from pg_catalog.btrim(p_revocation_tx)
     or (p_chain_verification->>'confirmationStatus') not in ('confirmed','finalized')
     or (p_chain_verification->>'confirmationStatus') is null then
    raise exception 'ONCHAIN_REVOCATION_PROOF_REQUIRED';
  end if;
  select * into v_row from private.qx_execution_sessions where id=p_session_id and status='revoking' for update;
  if not found then raise exception 'SESSION_NOT_REVOCING'; end if;
  if (p_chain_verification->>'network') is distinct from v_row.network then raise exception 'REVOCATION_NETWORK_MISMATCH'; end if;
  if v_row.network='bsc' and (p_chain_verification->>'chainId') is distinct from '56' then raise exception 'REVOCATION_CHAIN_ID_MISMATCH'; end if;
  update private.qx_execution_sessions set status='revoked',revocation_tx=pg_catalog.btrim(p_revocation_tx),
    revoked_at=pg_catalog.now(),secret_ciphertext='',secret_iv='',secret_auth_tag='',updated_at=pg_catalog.now()
    where id=p_session_id returning * into v_row;
  insert into private.qx_execution_events(session_id,event_type,network,tx_signature,details)
  values(v_row.id,'revoked',v_row.network,p_revocation_tx,
    pg_catalog.jsonb_build_object('status','revoked','onchainConfirmed',true,'encryptedKeyPurged',true,'chainVerification',p_chain_verification));
  return pg_catalog.jsonb_build_object('id',v_row.id,'network',v_row.network,'status','revoked',
    'encryptedKeyPurged',true,'revocationTx',v_row.revocation_tx);
end;
$function$;
revoke all on function public.qx_execution_session_confirm_revoked(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_session_confirm_revoked(uuid,text,jsonb) to service_role;

-- Enforce the prepared transaction and durable broadcast boundary at completion.
create or replace function public.qx_execution_job_finish(
 p_job_id uuid, p_worker_id text, p_status text,
 p_tx_signature text default null, p_failure_code text default null,
 p_result jsonb default '{}'::jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_job private.qx_execution_jobs%rowtype;
begin
 if p_status not in ('submitted','confirmed','failed') then raise exception 'INVALID_JOB_RESULT_STATUS'; end if;
 if p_worker_id is null or pg_catalog.length(pg_catalog.btrim(p_worker_id)) not between 8 and 128 then raise exception 'INVALID_WORKER_ID'; end if;
 if p_status in ('submitted','confirmed') and (p_tx_signature is null or pg_catalog.length(pg_catalog.btrim(p_tx_signature)) not between 16 and 200) then raise exception 'TX_SIGNATURE_REQUIRED'; end if;
 if p_status='failed' and (p_failure_code is null or pg_catalog.length(pg_catalog.btrim(p_failure_code)) not between 2 and 120) then raise exception 'FAILURE_CODE_REQUIRED'; end if;
 if p_result is null or pg_catalog.jsonb_typeof(p_result) <> 'object' then raise exception 'INVALID_JOB_RESULT'; end if;
 if p_status='confirmed' and (
   (p_result->>'chainVerified') is distinct from 'true'
   or (p_result->>'verifiedTxSignature') is distinct from pg_catalog.btrim(p_tx_signature)
   or (p_result->>'confirmationStatus') not in ('confirmed','finalized')
   or (p_result->>'confirmationStatus') is null
 ) then raise exception 'CHAIN_CONFIRMATION_EVIDENCE_REQUIRED'; end if;

 update private.qx_execution_jobs j
    set status=p_status,
        failure_code=case when p_failure_code is null then j.failure_code else pg_catalog.left(pg_catalog.btrim(p_failure_code),120) end,
        result=p_result,
        submitted_at=case when p_status in ('submitted','confirmed') then coalesce(j.submitted_at,pg_catalog.now()) else j.submitted_at end,
        chain_confirmation_status=case when p_status='confirmed' then p_result->>'confirmationStatus' when p_status='submitted' then 'processed' else 'failed' end,
        signed_tx_ciphertext=case when p_status in ('confirmed','failed') then null else j.signed_tx_ciphertext end,
        signed_tx_iv=case when p_status in ('confirmed','failed') then null else j.signed_tx_iv end,
        signed_tx_auth_tag=case when p_status in ('confirmed','failed') then null else j.signed_tx_auth_tag end,
        signed_tx_key_version=case when p_status in ('confirmed','failed') then null else j.signed_tx_key_version end,
        locked_until=null,
        updated_at=pg_catalog.now()
  where j.id=p_job_id and j.status='processing' and j.worker_id=p_worker_id
    and (
      (p_status in ('submitted','confirmed') and j.prepared_at is not null
        and j.broadcast_started_at is not null and j.tx_signature=pg_catalog.btrim(p_tx_signature))
      or (p_status='failed' and j.broadcast_started_at is null)
    )
  returning j.* into v_job;
 if not found then raise exception 'JOB_STATE_OR_BROADCAST_GUARD_FAILED'; end if;

 insert into private.qx_execution_events(session_id,event_type,network,tx_signature,details)
 values(v_job.session_id,
   case when p_status='submitted' then 'trade_submitted' when p_status='confirmed' then 'trade_confirmed' else 'trade_failed' end,
   v_job.network,v_job.tx_signature,
   pg_catalog.jsonb_build_object('jobId',v_job.id,'failureCode',v_job.failure_code,'result',v_job.result,'broadcastStartedAt',v_job.broadcast_started_at));
 return pg_catalog.jsonb_build_object('id',v_job.id,'status',v_job.status,'txSignature',v_job.tx_signature,'submittedAt',v_job.submitted_at);
end;
$function$;
revoke all on function public.qx_execution_job_finish(uuid,text,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_job_finish(uuid,text,text,text,text,jsonb) to service_role;
