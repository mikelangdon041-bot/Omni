-- LinkedIn jobs outside the user's territory are hidden: fit is 'in', 'out' or
-- 'not stated' (shown), '' until checked. seen_at hides items the user marked
-- seen with "Mark all seen"; new ones still appear.
alter table public.mail_sweep_items add column if not exists fit text not null default '';
alter table public.mail_sweep_items add column if not exists seen_at timestamptz;

-- Where the user lives, for the territory check. Service role only.
create table if not exists public.mail_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  home_location text not null default '',
  updated_at timestamptz not null default now()
);
alter table public.mail_settings enable row level security;

-- A job reposted in a new email is unread again but keeps its fit and seen state.
