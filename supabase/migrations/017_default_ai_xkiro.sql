-- New accounts start with the xkiro address and model instead of OpenAI's.
alter table public.settings alter column openai_base_url set default 'https://api.xkiro.com/v1';
alter table public.settings alter column openai_model set default 'openai/gpt-6-luna';
