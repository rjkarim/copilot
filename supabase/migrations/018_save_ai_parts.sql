-- Stop paying twice for the same AI text.
-- 1) Every finished AI answer of an article (its plan, intro, each product section, ...) is saved
--    on the article as soon as it arrives. A retry reuses those parts and only asks for the missing ones.
-- 2) "AI requests at the same time" (Settings): the scheduler starts no more articles than that allows,
--    so the provider does not answer "too many requests running at the same time".
-- 3) "Provider busy" errors put the article back without using up one of its 4 attempts (busy_retries counts them).
alter table public.articles
  add column if not exists ai_parts jsonb,
  add column if not exists busy_retries integer not null default 0;

alter table public.settings
  add column if not exists ai_max_parallel integer not null default 30
    check (ai_max_parallel between 3 and 500);
grant select (ai_max_parallel) on public.settings to authenticated;
grant update (ai_max_parallel) on public.settings to authenticated;

-- Adds one part to an article without overwriting parts saved at the same time by other requests.
create or replace function public.save_ai_part(p_article uuid, p_key text, p_value jsonb) returns void
language sql security definer set search_path = public as $$
  update public.articles set ai_parts = coalesce(ai_parts, '{}'::jsonb) || jsonb_build_object(p_key, p_value)
  where id = p_article;
$$;
revoke all on function public.save_ai_part(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.save_ai_part(uuid, text, jsonb) to service_role;

-- Same scheduler as before, plus a limit per user: an article sends at most 3 AI requests at
-- once, so at most ai_max_parallel / 3 articles (new and updates together) write at the same time.
create or replace function private.dispatch_articles() returns void
language plpgsql security definer set search_path = public, private as $$
declare
  fn_url text;
  secret text;
  rec record;
  started jsonb := '{}'::jsonb;  -- articles started in this run, per user
begin
  select value into fn_url from private.config where key = 'function_url';
  select value into secret from private.config where key = 'worker_secret';
  if fn_url is null or secret is null then return; end if;

  -- Stuck for more than 10 minutes: back into the queue (or Failed after the 4th attempt).
  for rec in
    update public.articles
       set status = case when attempts < 4 then 'queued' else 'failed' end,
           step = null, progress = 0,
           finished_at = case when attempts < 4 then null else now() end,
           error = case when attempts < 4
                        then 'Timed out while writing. Retrying automatically in 30 seconds (attempt ' || (attempts + 1) || ' of 4).'
                        else 'Timed out while writing, 4 times in a row. Click Retry to queue it again.' end
     where status = 'writing' and started_at < now() - interval '10 minutes'
    returning website_id, kind, status
  loop
    if rec.status = 'queued' then
      if rec.kind = 'new' then
        update public.websites set next_run_at = now() + interval '30 seconds' where id = rec.website_id;
      else
        update public.websites set update_next_run_at = now() + interval '30 seconds' where id = rec.website_id;
      end if;
    end if;
  end loop;

  -- Lane 1: the next queued keyword of each website.
  for rec in
    select w.user_id,
           (select a.id from public.articles a
             where a.website_id = w.id and a.kind = 'new' and a.status = 'queued'
             order by a.seq limit 1) as article_id,
           greatest(1, coalesce((select s.ai_max_parallel from public.settings s where s.user_id = w.user_id), 30) / 3) as cap
    from public.websites w
    where not w.paused
      and w.next_run_at <= now()
      and not exists (select 1 from public.settings s where s.user_id = w.user_id and s.ai_paused_at is not null)
      and not exists (select 1 from public.articles a
                       where a.website_id = w.id and a.kind = 'new' and a.status = 'writing')
    order by w.next_run_at
  loop
    continue when rec.article_id is null;
    continue when (select count(*) from public.articles a where a.user_id = rec.user_id and a.status = 'writing')
                  + coalesce((started ->> rec.user_id::text)::int, 0) >= rec.cap;
    update public.articles
       set status = 'writing', started_at = now(), finished_at = null, progress = 5,
           step = 'Starting', attempts = attempts + 1, error = null
     where id = rec.article_id and status = 'queued';
    if found then
      started := started || jsonb_build_object(rec.user_id::text, coalesce((started ->> rec.user_id::text)::int, 0) + 1);
      perform net.http_post(
        url := fn_url,
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-worker-secret', secret),
        body := jsonb_build_object('action', 'write', 'article_id', rec.article_id),
        timeout_milliseconds := 10000
      );
    end if;
  end loop;

  -- Lane 2: the next old post to update, for websites where updating is switched on.
  for rec in
    select w.id as website_id, w.user_id,
           greatest(1, coalesce((select s.ai_max_parallel from public.settings s where s.user_id = w.user_id), 30) / 3) as cap
    from public.websites w
    where w.update_enabled
      and w.update_next_run_at <= now()
      and not exists (select 1 from public.settings s where s.user_id = w.user_id and s.ai_paused_at is not null)
      and not exists (select 1 from public.articles a
                       where a.website_id = w.id and a.kind = 'update' and a.status = 'writing')
    order by w.update_next_run_at
  loop
    continue when (select count(*) from public.articles a where a.user_id = rec.user_id and a.status = 'writing')
                  + coalesce((started ->> rec.user_id::text)::int, 0) >= rec.cap;
    started := started || jsonb_build_object(rec.user_id::text, coalesce((started ->> rec.user_id::text)::int, 0) + 1);
    -- Hold the lane for up to 10 minutes; the writer sets the real sleep time when it finishes.
    update public.websites set update_next_run_at = now() + interval '10 minutes' where id = rec.website_id;
    perform net.http_post(
      url := fn_url,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-worker-secret', secret),
      body := jsonb_build_object('action', 'update_next', 'website_id', rec.website_id),
      timeout_milliseconds := 10000
    );
  end loop;
end $$;

notify pgrst, 'reload schema';
