-- Travel: the flights the user is booked on now, rebuilt by Claude from the
-- trail of airline and travel-agency emails (bookings, changes,
-- cancellations), and the calendar fixes that follow from it.
--
-- The Omni bridge sends the emails and the calendar's flight events to
-- /api/mcp/bridge/travel-plan; the server keeps the result here. Adding a
-- missing flight is automatic. Removing a stale or duplicate event waits for
-- the user's approval until they turn on automatic clean-up.

create table if not exists public.travel_flights (
  user_id uuid not null references auth.users (id) on delete cascade,
  flight_key text not null,           -- e.g. DL2267-2026-12-03
  airline text not null default '',
  flight_number text not null default '',
  origin text not null default '',
  destination text not null default '',
  depart_utc timestamptz,
  arrive_utc timestamptz,
  depart_local text not null default '',
  arrive_local text not null default '',
  confirmation text not null default '',
  updated_at timestamptz not null default now(),
  primary key (user_id, flight_key)
);
alter table public.travel_flights enable row level security;

create table if not exists public.travel_fixes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  entry_id text not null,             -- the Outlook calendar event
  subject text not null default '',
  start_utc timestamptz,
  reason text not null default '',
  status text not null default 'proposed' check (status in ('proposed', 'approved', 'applied', 'dismissed')),
  created_at timestamptz not null default now(),
  unique (user_id, entry_id)
);
alter table public.travel_fixes enable row level security;

create table if not exists public.travel_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  auto_cleanup boolean not null default false,
  last_plan_at timestamptz
);
alter table public.travel_settings enable row level security;
