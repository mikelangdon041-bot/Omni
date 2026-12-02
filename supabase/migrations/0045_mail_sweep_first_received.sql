-- Cleared mail: keep the date of the EARLIEST email each job, deal or alert
-- appeared in. The list sorts by it, so an old job reposted in today's email
-- keeps its place instead of looking new. first_seen stays the time the row
-- was added, which the page uses to mark what is new since the last visit.
alter table public.mail_sweep_items add column if not exists first_received timestamptz;
-- Backfill: the newest email is the best date kept for rows already recorded.
update public.mail_sweep_items set first_received = last_received where first_received is null;
alter table public.mail_sweep_items alter column first_received set not null;
create index if not exists mail_sweep_items_first_idx on public.mail_sweep_items (user_id, source, first_received desc);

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
                                                    url text, received timestamptz, entry_id text, message_id text, count integer,
                                                    first_received timestamptz)
     where r.source in ('linkedin', 'slickdeals', 'capitalone') and coalesce(r.item_key, '') <> ''
       and coalesce(r.entry_id, '') <> '' and r.received is not null
  ), agg as (
    select distinct on (source, item_key) source, item_key, title, detail, extra, url, received, entry_id, message_id,
           sum(greatest(coalesce(count, 1), 1)) over (partition by source, item_key)::integer as total,
           min(coalesce(first_received, received)) over (partition by source, item_key) as earliest
      from x
     order by source, item_key, received desc
  )
  insert into mail_sweep_items as s
    (user_id, source, item_key, title, detail, extra, url, first_received, last_received, email_count, entry_id, message_id)
  select uid, a.source, left(a.item_key, 300), left(coalesce(a.title, ''), 400), left(coalesce(a.detail, ''), 400),
         left(coalesce(a.extra, ''), 200), left(coalesce(a.url, ''), 600), a.earliest, a.received,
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
    first_received = least(s.first_received, excluded.first_received),
    last_received = greatest(s.last_received, excluded.last_received),
    trashed_at = now(),
    restored_at = null;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.mcp_bridge_sweep(text, jsonb) from public;
grant execute on function public.mcp_bridge_sweep(text, jsonb) to anon, authenticated;
