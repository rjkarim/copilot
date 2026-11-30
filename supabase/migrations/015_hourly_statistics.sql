-- The Statistics page's "Last hour" view charts completions in 5-minute steps.
create or replace function public.article_timeline(since timestamptz, bucket text, kind text default 'new')
returns table (bucket_start timestamptz, completed integer)
language sql stable set search_path = public as $$
  select case bucket
           when 'day' then date_trunc('day', a.finished_at)
           when '5min' then date_bin('5 minutes', a.finished_at, timestamptz '2000-01-01 00:00:00+00')
           else date_trunc('hour', a.finished_at)
         end,
         count(*)::int
  from public.articles a
  where a.status = 'completed' and a.finished_at >= since and a.kind = article_timeline.kind
  group by 1
  order by 1;
$$;
