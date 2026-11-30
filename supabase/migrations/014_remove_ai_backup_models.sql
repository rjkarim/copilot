-- Removes the backup AI models added in 013. One model (public.settings) writes again.
drop table if exists public.ai_models;
alter table public.settings
  drop column if exists main_limited_at,
  drop column if exists main_limit_message;
