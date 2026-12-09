-- LinkedIn often reposts the same job under a new job id. A repost of a job the
-- user already marked seen (same title, same company and place) arrives seen,
-- with the territory and details already worked out, so it never shows again.
create or replace function public.mail_job_repost_seen()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  prev record;
begin
  if new.source <> 'linkedin' or coalesce(new.detail, '') = '' then
    return new;
  end if;
  select seen_at, fit, summary, extra into prev
    from mail_sweep_items
   where user_id = new.user_id and source = 'linkedin' and item_key <> new.item_key
     and lower(title) = lower(new.title) and lower(detail) = lower(new.detail)
     and seen_at is not null
   order by seen_at desc
   limit 1;
  if found then
    new.seen_at := prev.seen_at;
    if coalesce(new.fit, '') = '' then new.fit := prev.fit; end if;
    if coalesce(new.summary, '') = '' then new.summary := prev.summary; end if;
    if coalesce(new.extra, '') = '' then new.extra := prev.extra; end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists mail_job_repost_seen on public.mail_sweep_items;
create trigger mail_job_repost_seen
  before insert on public.mail_sweep_items
  for each row execute function public.mail_job_repost_seen();