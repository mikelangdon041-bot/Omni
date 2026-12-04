-- Alert emails the user had already read still go to Trash, but the lists show
-- only what was unread: an item is unread if any email it came from was unread.
alter table public.mail_sweep_items add column if not exists unread boolean not null default false;

do $$
declare
  src text;
begin
  select pg_get_functiondef('public.mail_sweep_upsert(uuid, jsonb)'::regprocedure) into src;
  src := replace(src, 'first_received timestamptz, mailbox text, sender text, summary text)',
                      'first_received timestamptz, mailbox text, sender text, summary text, unread boolean)');
  src := replace(src, 'mailbox, sender, summary,
           sum(', 'mailbox, sender, summary,
           bool_or(coalesce(unread, false)) over (partition by source, item_key) as any_unread,
           sum(');
  src := replace(src, '     mailbox, sender, summary)
  select', '     mailbox, sender, summary, unread)
  select');
  src := replace(src, 'left(coalesce(a.summary, ''''), 4000)
    from agg a', 'left(coalesce(a.summary, ''''), 4000), a.any_unread
    from agg a');
  src := replace(src, '    restored_at = null;', '    unread = s.unread or excluded.unread,
    restored_at = null;');
  if position('a.any_unread' in src) = 0 or position('unread = s.unread or excluded.unread' in src) = 0
     or position('summary text, unread boolean)' in src) = 0 or position('mailbox, sender, summary, unread)' in src) = 0 then
    raise exception 'mail_sweep_upsert did not have the expected shape';
  end if;
  execute src;
end;
$$;

-- One copy of the upsert: the bridge's RPC checks its token and hands over.
create or replace function public.mcp_bridge_sweep(p_token text, p_items jsonb)
returns integer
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
  return public.mail_sweep_upsert(uid, p_items);
end;
$function$;

-- Summaries are only ever made from unread email.
update public.mail_sweep_items set unread = true where source = 'summary';
