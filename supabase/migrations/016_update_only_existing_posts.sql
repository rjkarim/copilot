-- The old-post updater only rewrites posts that were published before it started.
-- Posts published later are new and are left alone; once every older post is done,
-- the updater switches itself off. "Start over from the oldest" moves the limit to that moment.
alter table public.websites add column if not exists update_until timestamptz;
grant select (update_until) on public.websites to authenticated;
grant update (update_until) on public.websites to authenticated;

-- Websites that have already been updating: the limit is when their first update started.
update public.websites w
set update_until = coalesce(
  (select min(a.started_at) from public.articles a where a.website_id = w.id and a.kind = 'update'),
  now())
where w.update_until is null and (w.update_enabled or w.update_cursor is not null);
