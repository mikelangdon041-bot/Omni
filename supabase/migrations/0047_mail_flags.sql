-- Things the morning brief should raise, found by the Omni bridge in the
-- background so the brief's mail_checks call answers instantly:
--   payment  an email saying a payment failed, a card was declined or a bill
--            is overdue (each candidate confirmed by Claude first, so offers
--            whose fine print says "past due" stay out)
--   waiting  an email the user sent 3-21 days ago that no one has answered
--            (replaced as a whole by the bridge's daily pass)
create table if not exists public.mail_flags (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('payment', 'waiting')),
  mailbox text not null default '',
  item_key text not null,
  title text not null default '',
  detail text not null default '',
  who text not null default '',
  at timestamptz,
  entry_id text not null default '',
  created_at timestamptz not null default now(),
  unique (user_id, kind, item_key)
);
create index if not exists mail_flags_kind_idx on public.mail_flags (user_id, kind, at desc);
alter table public.mail_flags enable row level security;

create or replace function public.mcp_bridge_flags(p_token text, p_kind text, p_rows jsonb, p_replace boolean default false)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid;
  n integer;
begin
  select user_id into uid from outlook_bridges
   where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  if uid is null then
    raise exception 'unknown bridge token' using errcode = '28000';
  end if;
  if p_kind not in ('payment', 'waiting') then
    raise exception 'unknown flag kind';
  end if;
  if p_replace then
    delete from mail_flags where user_id = uid and kind = p_kind;
  end if;
  insert into mail_flags as f (user_id, kind, mailbox, item_key, title, detail, who, at, entry_id)
  select distinct on (r.item_key) uid, p_kind, left(coalesce(r.mailbox, ''), 200), left(r.item_key, 300),
         left(coalesce(r.title, ''), 400), left(coalesce(r.detail, ''), 600), left(coalesce(r.who, ''), 300),
         r.at, left(coalesce(r.entry_id, ''), 400)
    from jsonb_to_recordset(p_rows) as r(mailbox text, item_key text, title text, detail text, who text, at timestamptz, entry_id text)
   where coalesce(r.item_key, '') <> ''
   order by r.item_key
  on conflict (user_id, kind, item_key) do update set
    title = excluded.title, detail = excluded.detail, who = excluded.who, at = excluded.at, entry_id = excluded.entry_id;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.mcp_bridge_flags(text, text, jsonb, boolean) from public;
grant execute on function public.mcp_bridge_flags(text, text, jsonb, boolean) to anon, authenticated;
