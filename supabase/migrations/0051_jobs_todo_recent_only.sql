-- The main Gmail inbox held LinkedIn alerts back to September. Those listings
-- are mostly closed, so only look up details for jobs alerted in the last 3 weeks.
create or replace function public.mcp_bridge_jobs_todo(p_token text, p_limit integer default 10)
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
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'url', url, 'title', title, 'detail', detail))
                     from (select id, url, title, detail from mail_sweep_items
                            where user_id = uid and source = 'linkedin' and summary = ''
                              and url like 'https://www.linkedin.com/jobs/view/%'
                              and last_received >= now() - interval '21 days'
                            order by first_seen desc limit greatest(1, least(p_limit, 25))) j), '[]'::jsonb);
end;
$function$;
