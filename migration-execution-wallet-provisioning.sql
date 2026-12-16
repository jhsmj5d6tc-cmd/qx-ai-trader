-- Apply after the existing QX execution-session migration.
CREATE OR REPLACE FUNCTION public.qx_execution_session_create(
  p_user_id text, p_authorization_network text, p_authorization_wallet text,
  p_wallet_address text, p_provider text, p_secret_ciphertext text,
  p_secret_iv text, p_secret_auth_tag text, p_encryption_key_version integer,
  p_platform_fee_bps integer DEFAULT 50, p_expires_at timestamp with time zone DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
declare v_existing private.qx_execution_sessions%rowtype; v_id uuid;
begin
  if p_user_id is null or length(p_user_id)<8 or length(p_user_id)>256 then raise exception 'INVALID_EXECUTION_USER'; end if;
  if p_authorization_network<>'solana' or p_provider<>'turnkey' then raise exception 'UNSUPPORTED_EXECUTION_PROVIDER'; end if;
  if p_authorization_wallet is null or length(p_authorization_wallet)<32 or length(p_authorization_wallet)>44 then raise exception 'INVALID_AUTHORIZATION_WALLET'; end if;
  if p_wallet_address is null or length(p_wallet_address)<32 or length(p_wallet_address)>44 then raise exception 'INVALID_EXECUTION_WALLET'; end if;
  if p_secret_ciphertext is null or p_secret_iv is null or p_secret_auth_tag is null or p_encryption_key_version<>1 then raise exception 'INVALID_EXECUTION_SECRET'; end if;
  if p_platform_fee_bps<>50 then raise exception 'INVALID_PLATFORM_FEE'; end if;
  select * into v_existing from private.qx_execution_sessions s
   where s.user_id=p_user_id and s.network='solana' and s.status='active'
     and (s.expires_at is null or s.expires_at>pg_catalog.now())
   order by s.created_at desc limit 1;
  if found then return pg_catalog.jsonb_build_object('created',false,'sessionId',v_existing.id,'walletAddress',v_existing.wallet_address,'provider',v_existing.provider,'status',v_existing.status,'expiresAt',v_existing.expires_at); end if;
  insert into private.qx_execution_sessions(user_id,network,wallet_address,provider,status,secret_ciphertext,secret_iv,secret_auth_tag,encryption_key_version,platform_fee_bps,expires_at)
   values(p_user_id,'solana',p_wallet_address,'turnkey','active',p_secret_ciphertext,p_secret_iv,p_secret_auth_tag,p_encryption_key_version,p_platform_fee_bps,p_expires_at)
   returning id into v_id;
  return pg_catalog.jsonb_build_object('created',true,'sessionId',v_id,'walletAddress',p_wallet_address,'provider','turnkey','status','active','expiresAt',p_expires_at);
end;
$function$;
REVOKE ALL ON FUNCTION public.qx_execution_session_create(text,text,text,text,text,text,text,text,integer,integer,timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qx_execution_session_create(text,text,text,text,text,text,text,text,integer,integer,timestamp with time zone) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qx_execution_session_create(text,text,text,text,text,text,text,text,integer,integer,timestamp with time zone) TO service_role;
