-- Vaulted v1.46.3: crashes saved from the phones (reportCrash in src/App.js), so a release can be checked without a
-- screenshot. Phones can only add a row for their own login; nobody reads them through the API (Claude reads them
-- with the database tool).
create table if not exists public.app_errors (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid(),
  at timestamptz not null default now(),
  kind text not null check (kind in ('error', 'promise', 'screen')),
  message text not null check (char_length(message) <= 1000),
  stack text check (stack is null or char_length(stack) <= 4000),
  place text check (place is null or char_length(place) <= 300),
  version text check (version is null or char_length(version) <= 20),
  page text check (page is null or char_length(page) <= 200),
  agent text check (agent is null or char_length(agent) <= 200)
);
create index if not exists app_errors_at on public.app_errors (at desc);
alter table public.app_errors enable row level security;
create policy "app_errors add own" on public.app_errors for insert to authenticated with check (user_id = auth.uid());
grant insert on public.app_errors to authenticated;
