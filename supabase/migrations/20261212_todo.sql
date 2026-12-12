-- Vaulted v1.42.0: To-do (Calendar → To-do), shared by Glyn and Hollie.
--
-- todo_jobs: one row per job. kind 'regular' (done again and again; Vaulted learns how often from
--   its ticks) or 'oneoff' (done once). every_days = the rough "about every…" given when it was added
--   (regular only, optional). due_on = a date set by hand: a one-off's target date, or a regular
--   job's next date moved by hand (the app clears it when the job is next ticked).
-- todo_ticks: each day a job was done, and who did it (one per job per day). A one-off is done once
--   it has a tick.
-- todo_quotes: quotes for a job: the company, price, dates, contact, what's included, notes, files in
--   the private "quotes" bucket (<job id>/<quote id>/<doc id>.<ext>), whether it's the one chosen,
--   and the Budget one-off it was added to (scheduled_bills.id).
--
-- Household tables: anyone with a Vaulted profile (Glyn and Hollie) can read and change them.
-- Safe to run more than once.

create table if not exists public.todo_jobs (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 120),
  kind text not null default 'oneoff' check (kind in ('regular', 'oneoff')),
  every_days integer check (every_days is null or every_days between 1 and 3660),
  due_on date,
  notes text check (notes is null or char_length(notes) <= 2000),
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists todo_jobs_created_by_idx on public.todo_jobs (created_by);

create table if not exists public.todo_ticks (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.todo_jobs(id) on delete cascade,
  done_on date not null,
  done_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (job_id, done_on)
);
create index if not exists todo_ticks_done_by_idx on public.todo_ticks (done_by);

create table if not exists public.todo_quotes (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.todo_jobs(id) on delete cascade,
  company text,
  price numeric(10,2) check (price is null or price >= 0),
  quoted_on date,
  valid_until date,
  phone text,
  email text,
  includes text,
  notes text,
  docs jsonb not null default '[]'::jsonb,
  chosen boolean not null default false,
  bill_id bigint,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists todo_quotes_job_idx on public.todo_quotes (job_id);
create index if not exists todo_quotes_created_by_idx on public.todo_quotes (created_by);

alter table public.todo_jobs enable row level security;
alter table public.todo_ticks enable row level security;
alter table public.todo_quotes enable row level security;

drop policy if exists "household" on public.todo_jobs;
create policy "household" on public.todo_jobs for all to authenticated
  using (exists (select 1 from public.profiles p where p.id = (select auth.uid())))
  with check (exists (select 1 from public.profiles p where p.id = (select auth.uid())));
drop policy if exists "household" on public.todo_ticks;
create policy "household" on public.todo_ticks for all to authenticated
  using (exists (select 1 from public.profiles p where p.id = (select auth.uid())))
  with check (exists (select 1 from public.profiles p where p.id = (select auth.uid())));
drop policy if exists "household" on public.todo_quotes;
create policy "household" on public.todo_quotes for all to authenticated
  using (exists (select 1 from public.profiles p where p.id = (select auth.uid())))
  with check (exists (select 1 from public.profiles p where p.id = (select auth.uid())));

-- Quote files: a private bucket both phones can use. 20 MB each, PDFs and photos.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('quotes', 'quotes', false, 20971520, array['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "quotes: household read" on storage.objects;
create policy "quotes: household read" on storage.objects for select to authenticated
  using (bucket_id = 'quotes' and exists (select 1 from public.profiles p where p.id = (select auth.uid())));
drop policy if exists "quotes: household add" on storage.objects;
create policy "quotes: household add" on storage.objects for insert to authenticated
  with check (bucket_id = 'quotes' and exists (select 1 from public.profiles p where p.id = (select auth.uid())));
drop policy if exists "quotes: household change" on storage.objects;
create policy "quotes: household change" on storage.objects for update to authenticated
  using (bucket_id = 'quotes' and exists (select 1 from public.profiles p where p.id = (select auth.uid())))
  with check (bucket_id = 'quotes' and exists (select 1 from public.profiles p where p.id = (select auth.uid())));
drop policy if exists "quotes: household remove" on storage.objects;
create policy "quotes: household remove" on storage.objects for delete to authenticated
  using (bucket_id = 'quotes' and exists (select 1 from public.profiles p where p.id = (select auth.uid())));

-- Live updates on both phones.
do $$
declare t text;
begin
  foreach t in array array['todo_jobs', 'todo_ticks', 'todo_quotes'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
