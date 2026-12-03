-- Suggestions and richer alerts.
--
-- mail_senders learns what the user does with each sender's mail (how much
-- they deleted, how much sits unread) so the page can suggest Clear/Delete or
-- Summarize. LinkedIn jobs get enriched from the job page; the bridge asks
-- which ones still need it.

alter table public.mail_senders add column if not exists deleted_30d integer not null default 0;
alter table public.mail_senders add column if not exists unread_30d integer not null default 0;
-- Suggestions the user waved off stay off.
alter table public.mail_senders add column if not exists suggestion_dismissed boolean not null default false;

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
    (user_id, mailbox, sender, name, emails_30d, deleted_30d, unread_30d, last_received, last_subject, unsub_kind, unsub_url, unsub_mailto, scanned_at)
  select distinct on (lower(r.sender)) uid, p_mailbox, lower(r.sender), left(coalesce(r.name, ''), 200),
         greatest(coalesce(r.count, 0), 0), greatest(coalesce(r.deleted, 0), 0), greatest(coalesce(r.unread, 0), 0),
         r.last_received, left(coalesce(r.subject, ''), 300),
         case when r.kind in ('one-click', 'mailto', 'link') then r.kind else 'none' end,
         left(coalesce(r.url, ''), 2000), left(coalesce(r.mailto, ''), 1000), now()
    from jsonb_to_recordset(p_rows) as r(sender text, name text, count integer, deleted integer, unread integer,
                                         last_received timestamptz, subject text, kind text, url text, mailto text)
   where coalesce(r.sender, '') <> ''
   order by lower(r.sender), r.last_received desc nulls last
  on conflict (user_id, mailbox, sender) do update set
    name = excluded.name,
    emails_30d = excluded.emails_30d,
    deleted_30d = excluded.deleted_30d,
    unread_30d = excluded.unread_30d,
    last_received = excluded.last_received,
    last_subject = excluded.last_subject,
    unsub_kind = excluded.unsub_kind,
    unsub_url = excluded.unsub_url,
    unsub_mailto = excluded.unsub_mailto,
    scanned_at = now();
  get diagnostics n = row_count;
  update mail_senders set emails_30d = 0, deleted_30d = 0, unread_30d = 0
   where user_id = uid and mailbox = p_mailbox and scanned_at < now() - interval '1 hour';
  return n;
end;
$$;

-- LinkedIn jobs not yet enriched from their job page (newest first).
create or replace function public.mcp_bridge_jobs_todo(p_token text, p_limit integer default 10)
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
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'url', url, 'title', title, 'detail', detail))
                     from (select id, url, title, detail from mail_sweep_items
                            where user_id = uid and source = 'linkedin' and summary = '' and url like 'https://www.linkedin.com/jobs/view/%'
                            order by first_seen desc limit greatest(1, least(p_limit, 25))) j), '[]'::jsonb);
end;
$$;

revoke all on function public.mcp_bridge_senders(text, text, jsonb) from public;
revoke all on function public.mcp_bridge_jobs_todo(text, integer) from public;
grant execute on function public.mcp_bridge_senders(text, text, jsonb) to anon, authenticated;
grant execute on function public.mcp_bridge_jobs_todo(text, integer) to anon, authenticated;
