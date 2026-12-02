-- Cleared mail: the Omni bridge (public/outlook/omni-bridge.ps1) moves alert
-- emails (LinkedIn job alerts, Slickdeals, Capital One) from a mailbox's Inbox
-- to Trash and records what each one said here: one row per job, deal or
-- alert, with the email it came from. The connector's list_cleared_mail and
-- restore_cleared_mail tools read these rows and bring an email back.
--
-- Only the extracted line (job title and company, deal, alert headline) is
-- kept, never the email body.
create table if not exists public.mail_sweep_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  source text not null check (source in ('linkedin', 'slickdeals', 'capitalone')),
  -- LinkedIn job id, or the normalized subject for the others: the same job or
  -- deal in several emails is one row.
  item_key text not null,
  title text not null,
  detail text not null default '',
  extra text not null default '',
  url text not null default '',
  first_seen timestamptz not null default now(),
  last_received timestamptz not null,
  email_count integer not null default 1,
  -- The newest email this item came from, as it sits in Trash. The Outlook id
  -- can change once Gmail syncs, so the Message-ID is kept to find it again.
  entry_id text not null,
  message_id text not null default '',
  trashed_at timestamptz not null default now(),
  restored_at timestamptz,
  unique (user_id, source, item_key)
);
create index if not exists mail_sweep_items_list_idx on public.mail_sweep_items (user_id, source, last_received desc);
alter table public.mail_sweep_items enable row level security;

-- The PC reports what it just moved to Trash. p_items is an array of
-- {source, item_key, title, detail, extra, url, received, entry_id, message_id, count},
-- already one entry per (source, item_key).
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
  -- A retried batch can repeat a key; collapse to the newest email per key so
  -- one statement never updates the same row twice.
  with x as (
    select * from jsonb_to_recordset(p_items) as r(source text, item_key text, title text, detail text, extra text,
                                                    url text, received timestamptz, entry_id text, message_id text, count integer)
     where r.source in ('linkedin', 'slickdeals', 'capitalone') and coalesce(r.item_key, '') <> ''
       and coalesce(r.entry_id, '') <> '' and r.received is not null
  ), agg as (
    select distinct on (source, item_key) source, item_key, title, detail, extra, url, received, entry_id, message_id,
           sum(greatest(coalesce(count, 1), 1)) over (partition by source, item_key)::integer as total
      from x
     order by source, item_key, received desc
  )
  insert into mail_sweep_items as s
    (user_id, source, item_key, title, detail, extra, url, last_received, email_count, entry_id, message_id)
  select uid, a.source, left(a.item_key, 300), left(coalesce(a.title, ''), 400), left(coalesce(a.detail, ''), 400),
         left(coalesce(a.extra, ''), 200), left(coalesce(a.url, ''), 600), a.received,
         a.total, a.entry_id, coalesce(a.message_id, '')
    from agg a
  on conflict (user_id, source, item_key) do update set
    title = excluded.title,
    detail = case when excluded.detail <> '' then excluded.detail else s.detail end,
    extra = case when excluded.extra <> '' then excluded.extra else s.extra end,
    url = case when excluded.url <> '' then excluded.url else s.url end,
    email_count = s.email_count + excluded.email_count,
    entry_id = case when excluded.last_received >= s.last_received then excluded.entry_id else s.entry_id end,
    message_id = case when excluded.last_received >= s.last_received then excluded.message_id else s.message_id end,
    last_received = greatest(s.last_received, excluded.last_received),
    trashed_at = now(),
    restored_at = null;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.mcp_bridge_sweep(text, jsonb) from public;
grant execute on function public.mcp_bridge_sweep(text, jsonb) to anon, authenticated;
