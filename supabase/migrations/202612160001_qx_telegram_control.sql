-- Secure Telegram account pairing and wallet binding for QX.
create table if not exists public.qx_telegram_pairing_codes (
  id bigserial primary key,
  network text not null check (network in ('solana','bsc')),
  wallet text not null,
  code_hash text not null unique check (code_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.qx_telegram_links (
  telegram_user_id text primary key,
  chat_id text not null,
  network text not null check (network in ('solana','bsc')),
  wallet text not null,
  linked_at timestamptz not null default now(),
  unique (network, wallet)
);

alter table public.qx_telegram_pairing_codes enable row level security;
alter table public.qx_telegram_links enable row level security;
revoke all on public.qx_telegram_pairing_codes from anon, authenticated;
revoke all on public.qx_telegram_links from anon, authenticated;
grant all on public.qx_telegram_pairing_codes, public.qx_telegram_links to service_role;
grant usage, select on sequence public.qx_telegram_pairing_codes_id_seq to service_role;

create or replace function public.qx_telegram_create_pairing(
  p_network text, p_wallet text, p_code_hash text, p_expires_at timestamptz
) returns boolean
language plpgsql security definer set search_path = public
as $$
begin
  if p_network not in ('solana','bsc')
     or p_wallet is null or length(p_wallet) < 32
     or p_code_hash !~ '^[a-f0-9]{64}$'
     or p_expires_at <= now()
     or p_expires_at > now() + interval '6 minutes' then
    raise exception 'invalid telegram pairing request';
  end if;
  insert into public.qx_telegram_pairing_codes(network,wallet,code_hash,expires_at)
  values (p_network,p_wallet,p_code_hash,p_expires_at);
  return true;
end;
$$;

create or replace function public.qx_telegram_consume_pairing(
  p_code_hash text, p_telegram_user_id text, p_chat_id text
) returns table(linked boolean, network text, wallet text)
language plpgsql security definer set search_path = public
as $$
declare
  pairing public.qx_telegram_pairing_codes%rowtype;
begin
  if p_telegram_user_id is null or p_chat_id is null
     or p_telegram_user_id !~ '^[0-9]{1,24}$'
     or p_chat_id !~ '^-?[0-9]{1,24}$'
     or p_code_hash !~ '^[a-f0-9]{64}$' then
    return query select false, null::text, null::text;
    return;
  end if;

  update public.qx_telegram_pairing_codes c
     set consumed_at = now()
   where c.code_hash = p_code_hash
     and c.consumed_at is null
     and c.expires_at > now()
   returning c.* into pairing;

  if not found then
    return query select false, null::text, null::text;
    return;
  end if;

  insert into public.qx_telegram_links(telegram_user_id,chat_id,network,wallet)
  values (p_telegram_user_id,p_chat_id,pairing.network,pairing.wallet)
  on conflict (telegram_user_id) do update
    set chat_id = excluded.chat_id,
        network = excluded.network,
        wallet = excluded.wallet,
        linked_at = now();

  return query select true, pairing.network, pairing.wallet;
exception when unique_violation then
  return query select false, null::text, null::text;
end;
$$;

create or replace function public.qx_telegram_get_link(p_telegram_user_id text)
returns table(telegram_user_id text, chat_id text, network text, wallet text)
language sql security definer set search_path = public
as $$
  select l.telegram_user_id,l.chat_id,l.network,l.wallet
  from public.qx_telegram_links l
  where l.telegram_user_id = p_telegram_user_id
  limit 1;
$$;

revoke all on function public.qx_telegram_create_pairing(text,text,text,timestamptz) from public, anon, authenticated;
revoke all on function public.qx_telegram_consume_pairing(text,text,text) from public, anon, authenticated;
revoke all on function public.qx_telegram_get_link(text) from public, anon, authenticated;
grant execute on function public.qx_telegram_create_pairing(text,text,text,timestamptz) to service_role;
grant execute on function public.qx_telegram_consume_pairing(text,text,text) to service_role;
grant execute on function public.qx_telegram_get_link(text) to service_role;
