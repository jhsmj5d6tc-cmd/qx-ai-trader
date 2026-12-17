-- Re-check active delegated trading authorization before claim, sign preparation,
-- and the irreversible broadcast boundary.
CREATE OR REPLACE FUNCTION private.qx_is_trading_authorized_for_user(p_user_id text, p_network text)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO '' AS $function$
 SELECT EXISTS (
  SELECT 1 FROM private.qx_trading_authorizations a
  WHERE a.network=p_network
   AND a.wallet=pg_catalog.split_part(p_user_id,':',2)
   AND a.status='active'
   AND a.created_at>pg_catalog.now()-interval '120 minutes'
 );
$function$;
REVOKE ALL ON FUNCTION private.qx_is_trading_authorized_for_user(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.qx_is_trading_authorized_for_user(text,text) FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.qx_execution_job_claim(p_worker_id text,p_lease_seconds integer DEFAULT 120,p_networks text[] DEFAULT ARRAY['solana'::text])
RETURNS SETOF jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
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
  and private.qx_is_trading_authorized_for_user(j.user_id,j.network)
  and (j.status='queued' or (j.status='processing' and j.locked_until<pg_catalog.now() and j.broadcast_started_at is null))
 order by j.created_at for update of j skip locked limit 1;
 if not found then return; end if;
 update private.qx_execution_jobs set status='processing',worker_id=p_worker_id,
  locked_until=pg_catalog.now()+pg_catalog.make_interval(secs=>p_lease_seconds),
  tx_signature=null,signed_tx_ciphertext=null,signed_tx_iv=null,signed_tx_auth_tag=null,
  signed_tx_key_version=null,prepared_at=null,broadcast_started_at=null,updated_at=pg_catalog.now()
 where id=v_job.id returning * into v_job;
 return next pg_catalog.jsonb_build_object('id',v_job.id,'sessionId',v_job.session_id,'network',v_job.network,
  'side',v_job.side,'tokenMint',v_job.token_mint,'unsignedTransaction',v_job.unsigned_transaction,'quoteMetadata',v_job.quote_metadata);
end $function$;

CREATE OR REPLACE FUNCTION public.qx_execution_job_prepare(p_job_id uuid,p_worker_id text,p_tx_signature text,p_signed_tx_ciphertext text,p_signed_tx_iv text,p_signed_tx_auth_tag text,p_signed_tx_key_version text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
declare v_count integer;
begin
 if p_tx_signature is null or pg_catalog.length(p_tx_signature) not between 16 and 200
  or p_signed_tx_ciphertext is null or p_signed_tx_iv is null or p_signed_tx_auth_tag is null or p_signed_tx_key_version is null
 then raise exception 'INVALID_PREPARED_TRANSACTION'; end if;
 update private.qx_execution_jobs j set tx_signature=p_tx_signature,signed_tx_ciphertext=p_signed_tx_ciphertext,
  signed_tx_iv=p_signed_tx_iv,signed_tx_auth_tag=p_signed_tx_auth_tag,signed_tx_key_version=p_signed_tx_key_version,
  prepared_at=pg_catalog.now(),updated_at=pg_catalog.now()
 where j.id=p_job_id and j.status='processing' and j.worker_id=p_worker_id and j.locked_until>pg_catalog.now()
  and j.broadcast_started_at is null and j.prepared_at is null
  and private.qx_is_trading_authorized_for_user(j.user_id,j.network);
 get diagnostics v_count=row_count; return v_count=1;
end $function$;

CREATE OR REPLACE FUNCTION public.qx_execution_job_mark_broadcast(p_job_id uuid,p_worker_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
declare v_count integer;
begin
 update private.qx_execution_jobs j set broadcast_started_at=pg_catalog.now(),updated_at=pg_catalog.now()
 where j.id=p_job_id and j.status='processing' and j.worker_id=p_worker_id and j.locked_until>pg_catalog.now()
  and j.prepared_at is not null and j.broadcast_started_at is null
  and private.qx_is_trading_authorized_for_user(j.user_id,j.network);
 get diagnostics v_count=row_count; return v_count=1;
end $function$;

REVOKE ALL ON FUNCTION public.qx_execution_job_claim(text,integer,text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qx_execution_job_claim(text,integer,text[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qx_execution_job_claim(text,integer,text[]) TO service_role;
REVOKE ALL ON FUNCTION public.qx_execution_job_prepare(uuid,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qx_execution_job_prepare(uuid,text,text,text,text,text,text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qx_execution_job_prepare(uuid,text,text,text,text,text,text) TO service_role;
REVOKE ALL ON FUNCTION public.qx_execution_job_mark_broadcast(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qx_execution_job_mark_broadcast(uuid,text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qx_execution_job_mark_broadcast(uuid,text) TO service_role;
