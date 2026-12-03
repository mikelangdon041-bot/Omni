-- Mail hub: the user's own rules for clearing and summarizing senders, a
-- daily scan of who emails them (with how to unsubscribe), and generic
-- cleared/summarized items alongside the built-in alert sources (0044).
--
-- Every mailbox here is one of the Outlook accounts on the user's PC, which
-- does the scanning and moving through the Omni bridge.

-- Items: two new kinds, and which mailbox and sender each came from.
alter table public.mail_sweep_items drop constraint if exists mail_sweep_items_source_check;
alter table public.mail_sweep_items add constraint mail_sweep_items_source_check
  check (source in ('linkedin', 'slickdeals', 'capitalone', 'cleared', 'summary'));
-- '' means the bridge's default alerts mailbox (rows recorded before 0046).
alter table public.mail_sweep_items add column if not exists mailbox text not null default '';
alter table public.mail_sweep_items add column if not exists sender text not null default '';
-- For 'summary' items: Claude's few-line summary of the email.
alter table public.mail_sweep_items add column if not exists summary text not null default '';

-- "Clear everything from this sender" / "summarize this sender" rules.
-- sender is a lowercased address, or '@domain' for a whole domain.
create table if not exists public.mail_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  mailbox text not null,
  sender text not null,
  action text not null check (action in ('clear', 'summarize')),
  created_at timestamptz not null default now(),
  unique (user_id, mailbox, sender)
);
alter table public.mail_rules enable row level security;

-- Who emails the user, from the bridge's daily scan of each mailbox (Inbox
-- and Trash, last 30 days), and how each one can be unsubscribed from.
create table if not exists public.mail_senders (
  user_id uuid not null references auth.users (id) on delete cascade,
  mailbox text not null,
  sender text not null,
  name text not null default '',
  emails_30d integer not null default 0,
  last_received timestamptz,
  last_subject text not null default '',
  -- one-click (RFC 8058 POST), mailto, link (a page to open), or none.
  unsub_kind text not null default 'none' check (unsub_kind in ('one-click', 'mailto', 'link', 'none')),
  unsub_url text not null default '',
  unsub_mailto text not null default '',
  -- '' (not tried), done, needs_you (the page needs a person), failed.
  unsub_status text not null default '' check (unsub_status in ('', 'done', 'needs_you', 'failed')),
  unsub_note text not null default '',
  unsub_at timestamptz,
  scanned_at timestamptz not null default now(),
  primary key (user_id, mailbox, sender)
);
create index if not exists mail_senders_rank_idx on public.mail_senders (user_id, mailbox, emails_30d desc);
alter table public.mail_senders enable row level security;

-- The PC reads the rules each sweep.
create or replace function public.mcp_bridge_rules(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid;
begin
  select user_id into uid from outlook_bridges
   where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  if uid is null then
    raise exception 'unknown bridge token' using errcode = '28000';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('mailbox', mailbox, 'sender', sender, 'action', action))
                     from mail_rules where user_id = uid), '[]'::jsonb);
end;
$$;

-- The PC reports one mailbox's daily sender scan. Unsubscribe outcomes the
-- server recorded are kept; senders missing from this scan drop to zero.
create or replace function public.mcp_bridge_senders(p_token text, p_mailbox text, p_rows jsonb)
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
  insert into mail_senders as s
    (user_id, mailbox, sender, name, emails_30d, last_received, last_subject, unsub_kind, unsub_url, unsub_mailto, scanned_at)
  select distinct on (lower(r.sender)) uid, p_mailbox, lower(r.sender), left(coalesce(r.name, ''), 200),
         greatest(coalesce(r.count, 0), 0), r.last_received, left(coalesce(r.subject, ''), 300),
         case when r.kind in ('one-click', 'mailto', 'link') then r.kind else 'none' end,
         left(coalesce(r.url, ''), 2000), left(coalesce(r.mailto, ''), 1000), now()
    from jsonb_to_recordset(p_rows) as r(sender text, name text, count integer, last_received timestamptz,
                                         subject text, kind text, url text, mailto text)
   where coalesce(r.sender, '') <> ''
   order by lower(r.sender), r.last_received desc nulls last
  on conflict (user_id, mailbox, sender) do update set
    name = excluded.name,
    emails_30d = excluded.emails_30d,
    last_received = excluded.last_received,
    last_subject = excluded.last_subject,
    unsub_kind = excluded.unsub_kind,
    unsub_url = excluded.unsub_url,
    unsub_mailto = excluded.unsub_mailto,
    scanned_at = now();
  get diagnostics n = row_count;
  update mail_senders set emails_30d = 0
   where user_id = uid and mailbox = p_mailbox and scanned_at < now() - interval '1 hour';
  return n;
end;
$$;

-- Sweep records now carry mailbox, sender and summary too.
create or replace function public.mcp_bridge_sweep(p_token text, p_items jsonb)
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
  with x as (
    select * from jsonb_to_recordset(p_items) as r(source text, item_key text, title text, detail text, extra text,
                                                    url text, received timestamptz, entry_id text, message_id text, count integer,
                                                    first_received timestamptz, mailbox text, sender text, summary text)
     where r.source in ('linkedin', 'slickdeals', 'capitalone', 'cleared', 'summary') and coalesce(r.item_key, '') <> ''
       and coalesce(r.entry_id, '') <> '' and r.received is not null
  ), agg as (
    select distinct on (source, item_key) source, item_key, title, detail, extra, url, received, entry_id, message_id,
           mailbox, sender, summary,
           sum(greatest(coalesce(count, 1), 1)) over (partition by source, item_key)::integer as total,
           min(coalesce(first_received, received)) over (partition by source, item_key) as earliest
      from x
     order by source, item_key, received desc
  )
  insert into mail_sweep_items as s
    (user_id, source, item_key, title, detail, extra, url, first_received, last_received, email_count, entry_id, message_id,
     mailbox, sender, summary)
  select uid, a.source, left(a.item_key, 300), left(coalesce(a.title, ''), 400), left(coalesce(a.detail, ''), 400),
         left(coalesce(a.extra, ''), 200), left(coalesce(a.url, ''), 600), a.earliest, a.received,
         a.total, a.entry_id, coalesce(a.message_id, ''), left(coalesce(a.mailbox, ''), 200),
         left(lower(coalesce(a.sender, '')), 200), left(coalesce(a.summary, ''), 4000)
    from agg a
  on conflict (user_id, source, item_key) do update set
    title = excluded.title,
    detail = case when excluded.detail <> '' then excluded.detail else s.detail end,
    extra = case when excluded.extra <> '' then excluded.extra else s.extra end,
    url = case when excluded.url <> '' then excluded.url else s.url end,
    summary = case when excluded.summary <> '' then excluded.summary else s.summary end,
    mailbox = case when excluded.mailbox <> '' then excluded.mailbox else s.mailbox end,
    sender = case when excluded.sender <> '' then excluded.sender else s.sender end,
    email_count = s.email_count + excluded.email_count,
    entry_id = case when excluded.last_received >= s.last_received then excluded.entry_id else s.entry_id end,
    message_id = case when excluded.last_received >= s.last_received then excluded.message_id else s.message_id end,
    first_received = least(s.first_received, excluded.first_received),
    last_received = greatest(s.last_received, excluded.last_received),
    trashed_at = now(),
    restored_at = null;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.mcp_bridge_rules(text) from public;
revoke all on function public.mcp_bridge_senders(text, text, jsonb) from public;
revoke all on function public.mcp_bridge_sweep(text, jsonb) from public;
grant execute on function public.mcp_bridge_rules(text) to anon, authenticated;
grant execute on function public.mcp_bridge_senders(text, text, jsonb) to anon, authenticated;
grant execute on function public.mcp_bridge_sweep(text, jsonb) to anon, authenticated;
