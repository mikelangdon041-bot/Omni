-- The alert senders are now swept in every personal mailbox, so one job can
-- arrive in two. An item's mailbox must always be the newest email's mailbox
-- (the one entry_id points at), or Back to Inbox looks in the wrong place.
do $$
declare
  src text;
begin
  select pg_get_functiondef('public.mcp_bridge_sweep(text, jsonb)'::regprocedure) into src;
  src := replace(src,
    'mailbox = case when excluded.mailbox <> '''' then excluded.mailbox else s.mailbox end',
    'mailbox = case when excluded.mailbox <> '''' and excluded.last_received >= s.last_received then excluded.mailbox else s.mailbox end');
  if position('excluded.last_received >= s.last_received then excluded.mailbox' in src) = 0 then
    raise exception 'mcp_bridge_sweep did not contain the expected mailbox clause';
  end if;
  execute src;
end;
$$;
