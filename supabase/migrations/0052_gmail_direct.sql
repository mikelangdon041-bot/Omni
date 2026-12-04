-- Gmail connected straight to Omni (Google OAuth, gmail.modify), so an alerts
-- account is cleared on the server every 15 minutes with the PC off.

-- One row per connected Gmail account. refresh_token is sealed (AES-GCM under
-- MCP_TOKEN_KEY) before it gets here. Service role only: RLS on, no policies.
create table if not exists public.gmail_accounts (
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  refresh_token text not null,
  connected_at timestamptz not null default now(),
  last_sweep_at timestamptz,
  last_error text not null default '',
  primary key (user_id, email)
);
alter table public.gmail_accounts enable row level security;

-- Emails brought back to the Inbox stay there: the sweep skips their Message-IDs.
create table if not exists public.gmail_kept (
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  message_id text not null,
  kept_at timestamptz not null default now(),
  primary key (user_id, email, message_id)
);
alter table public.gmail_kept enable row level security;

-- Shared secrets for scheduled callers, stored as SHA-256 only. The plaintext
-- lives in the pg_cron job that sends it.
create table if not exists public.cron_keys (
  name text primary key,
  token_hash text not null,
  created_at timestamptz not null default now()
);
alter table public.cron_keys enable row level security;

-- The upsert behind mcp_bridge_sweep, callable by the server for a user id.
do $$
declare
  src text;
begin
  select pg_get_functiondef('public.mcp_bridge_sweep(text, jsonb)'::regprocedure) into src;
  src := replace(src, 'public.mcp_bridge_sweep(p_token text, p_items jsonb)', 'public.mail_sweep_upsert(p_user uuid, p_items jsonb)');
  src := regexp_replace(src,
    'select user_id into uid from outlook_bridges\s+where token_hash = [^;]+;\s+if uid is null then\s+raise exception ''unknown bridge token'' using errcode = ''28000'';\s+end if;',
    'uid := p_user;');
  if position('uid := p_user;' in src) = 0 then
    raise exception 'mcp_bridge_sweep did not have the expected token check';
  end if;
  execute src;
end;
$$;
revoke all on function public.mail_sweep_upsert(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.mail_sweep_upsert(uuid, jsonb) to service_role;

-- The bridge leaves server-connected Gmail accounts alone.
create or replace function public.mcp_bridge_gmail_connected(p_token text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  uid uuid;
begin
  select user_id into uid from outlook_bridges
   where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  if uid is null then
    raise exception 'unknown bridge token' using errcode = '28000';
  end if;
  return coalesce((select jsonb_agg(email) from gmail_accounts where user_id = uid and last_error = ''), '[]'::jsonb);
end;
$function$;
