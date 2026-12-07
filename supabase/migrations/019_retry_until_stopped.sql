-- Errors no longer end in Failed after 4 tries, and the sleep time is only used after a completed article.
-- A failed try is retried right away 5 times, then every 5 minutes until it works or you stop it.
-- Same scheduler as migration 018; only the "stuck for 10 minutes" rule changes to match.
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

  -- Stuck for more than 10 minutes: back into the queue, never Failed. The first 5 retries start
  -- right away; after that it is tried again every 5 minutes until it works or you stop it.
  for rec in
    update public.articles
       set status = 'queued', step = null, progress = 0, finished_at = null,
           error = case when attempts <= 5
                        then 'Timed out while writing. Retrying now (retry ' || attempts || ' of 5).'
                        else 'Timed out while writing. Trying again every 5 minutes until it works or you stop it (try ' || (attempts + 1) || ').' end
     where status = 'writing' and started_at < now() - interval '10 minutes'
    returning website_id, kind, attempts
  loop
    if rec.kind = 'new' then
      update public.websites set next_run_at = now() + case when rec.attempts <= 5 then interval '0' else interval '5 minutes' end
       where id = rec.website_id;
    else
      update public.websites set update_next_run_at = now() + case when rec.attempts <= 5 then interval '0' else interval '5 minutes' end
       where id = rec.website_id;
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
