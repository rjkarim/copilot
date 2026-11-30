-- Backup AI models. The model in public.settings writes first; when its provider says
-- the usage limit is reached, the writer moves on to these, oldest first. Writing is
-- paused only when every model is out.
create table public.ai_models (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  base_url text not null check (base_url ~* '^https://'),
  api_key text not null,
  model text not null,
  key_hint text generated always as (nullif(right(api_key, 4), '')) stored,
  limited_at timestamptz,
  limit_message text,
  created_at timestamptz not null default now()
);
create index ai_models_user on public.ai_models (user_id, created_at);
alter table public.ai_models enable row level security;
create policy "own ai models" on public.ai_models for all
  using (user_id = auth.uid()) with check (user_id = auth.uid());
-- The key can be saved from the browser but never read back.
revoke all on public.ai_models from anon, authenticated;
grant select (id, user_id, base_url, model, key_hint, limited_at, limit_message, created_at) on public.ai_models to authenticated;
grant insert (base_url, api_key, model) on public.ai_models to authenticated;
grant delete on public.ai_models to authenticated;

-- The same "limit reached" mark for the main model.
alter table public.settings
  add column if not exists main_limited_at timestamptz,
  add column if not exists main_limit_message text;
grant select (main_limited_at, main_limit_message) on public.settings to authenticated;
grant update (main_limited_at, main_limit_message) on public.settings to authenticated;
