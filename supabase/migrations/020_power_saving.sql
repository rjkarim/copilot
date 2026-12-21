-- Power Saving mode, chosen per website (off by default). Money articles then use the
-- Azon Lite plugin's shortcodes for the product table and the detailed reviews, and the
-- AI writes only the intro, buying guide and optional FAQ.
-- Run this once in Supabase Dashboard > SQL Editor (after 001-019).

alter table public.websites
  add column if not exists power_saving boolean not null default false;
grant select (power_saving) on public.websites to authenticated;
grant insert (power_saving) on public.websites to authenticated;
grant update (power_saving) on public.websites to authenticated;

create or replace view public.website_overview with (security_invoker = true) as
select
  w.id, w.user_id, w.name, w.url, w.wp_username, w.tracking_id, w.marketplace, w.language,
  w.post_status, w.sleep_seconds, w.paused, w.wp_published, w.wp_drafts, w.wp_synced_at,
  w.wp_error, w.next_run_at, w.created_at, w.has_wp_password,
  coalesce(s.queued, 0)::int as queued,
  coalesce(s.writing, 0)::int as writing,
  coalesce(s.completed, 0)::int as completed,
  coalesce(s.failed, 0)::int as failed,
  cur.keyword as current_keyword,
  cur.step as current_step,
  cur.progress as current_progress,
  w.amazon_version,
  (w.amazon_account_id is not null or w.has_amazon_keys) as has_amazon_keys,
  w.amazon_account_id,
  w.update_enabled, w.update_sleep_seconds, w.update_product_count, w.update_include_faq,
  w.update_next_run_at, w.update_cursor, w.update_remaining, w.update_error,
  coalesce(u.done, 0)::int as updates_done,
  coalesce(u.failed, 0)::int as updates_failed,
  ucur.keyword as update_keyword,
  ucur.step as update_step,
  ucur.progress as update_progress,
  w.product_count,
  w.power_saving
from public.websites w
left join lateral (
  select
    count(*) filter (where a.status = 'queued') as queued,
    count(*) filter (where a.status = 'writing') as writing,
    count(*) filter (where a.status = 'completed') as completed,
    count(*) filter (where a.status = 'failed') as failed
  from public.articles a where a.website_id = w.id and a.kind = 'new'
) s on true
left join lateral (
  select a.keyword, a.step, a.progress
  from public.articles a where a.website_id = w.id and a.kind = 'new' and a.status = 'writing'
  order by a.started_at desc limit 1
) cur on true
left join lateral (
  select
    count(*) filter (where a.status = 'completed') as done,
    count(*) filter (where a.status = 'failed') as failed
  from public.articles a where a.website_id = w.id and a.kind = 'update'
) u on true
left join lateral (
  select a.keyword, a.step, a.progress
  from public.articles a where a.website_id = w.id and a.kind = 'update' and a.status = 'writing'
  order by a.started_at desc limit 1
) ucur on true;
grant select on public.website_overview to authenticated;

-- Make the API notice the changes right away.
notify pgrst, 'reload schema';
