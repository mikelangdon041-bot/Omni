-- What waits on the Cleared Mail page: the same rows the page lists by default
-- (unread alerts and summaries, every cleared email; not seen, not hidden by
-- territory, not brought back). Nothing here resets on its own: only the user
-- marking items seen, or bringing them back, takes them off the count. Used by
-- the morning brief (mail_checks) and the PC's morning and evening notification.
create or replace function public.mail_review_pending(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $function$
  with p as (
    select source, title, summary, first_received
      from mail_sweep_items
     where user_id = p_user
       and (unread or source = 'cleared')
       and seen_at is null
       and fit <> 'out'
       and restored_at is null
  )
  select jsonb_build_object(
    'total', (select count(*) from p),
    'counts', coalesce((select jsonb_object_agg(source, n) from (select source, count(*) n from p group by source) c), '{}'::jsonb),
    'top', coalesce((select jsonb_agg(jsonb_build_object('title', title, 'line', split_part(coalesce(summary, ''), E'\n', 1)))
                       from (select title, summary from p where source = 'summary' order by first_received desc nulls last limit 2) t), '[]'::jsonb)
  );
$function$;
revoke all on function public.mail_review_pending(uuid) from public, anon, authenticated;
grant execute on function public.mail_review_pending(uuid) to service_role;

-- The bridge's view of the same thing, by its token.
create or replace function public.mcp_bridge_review(p_token text)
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
  return public.mail_review_pending(uid);
end;
$function$;
