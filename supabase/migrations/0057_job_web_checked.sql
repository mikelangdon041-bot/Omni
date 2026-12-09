-- When Omni last looked a LinkedIn job up on the web, so a posting it can't find
-- is searched once, not every 15 minutes (the PC still tries LinkedIn itself).
alter table public.mail_sweep_items add column if not exists web_checked_at timestamptz;
