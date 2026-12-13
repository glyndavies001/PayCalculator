-- Vaulted v1.46.0: Glyn's Gmail linked straight to Vaulted (no Google script). (Applied as mail.)
--
-- The inbox edge function signs in to Gmail with the Google app Calendar uses (read-only: the
-- gmail.readonly scope) and, every 30 minutes, lists new emails in Post (mail_items), saves Xero's
-- payslips and his providers' PDFs to the inbox (inbox_items, as in v1.45.0), reads JLI's rota into
-- work_shifts (pushed to the Vaulted calendar from his phone) and sends JLI's timesheets to
-- /api/timesheet. His phone has Claude (Haiku 5.5) flag what needs him, and logs what it changes by
-- itself (prices, to-do ticks, policy documents, bills from email) in auto_done, with what Undo needs.
-- Everything here is Glyn's only.

-- The Gmail sign-in: server only. One row.
create table if not exists public.mail_link (
  id integer primary key default 1 check (id = 1),
  owner_id uuid references auth.users (id) on delete set null,
  email text,
  access_token text,
  refresh_token text,
  access_expires timestamptz,
  scope text,
  status text check (status is null or status in ('ok', 'reauth')),
  last_error text,
  pending_state text,
  pending_at timestamptz,
  consented_at timestamptz,
  linked_at timestamptz,
  refresh_lock timestamptz,
  sync_lock timestamptz,
  synced_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.mail_link enable row level security;
revoke all on public.mail_link from anon, authenticated;
grant all on public.mail_link to service_role;

-- Post: his emails from the last 60 days, what Vaulted did with each (handled), and Claude's read of it
-- (needs = it needs him; why, tag, due; bill = {company, amount, due} for a bill). Only the function adds
-- them; his phone, after two-step, reads them and writes the flags and Done (cleared_at).
create table if not exists public.mail_items (
  gmail_id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  thread_id text,
  from_name text,
  from_addr text,
  subject text,
  snippet text,
  excerpt text,                              -- the start of the email's text, for Claude's read
  received_at timestamptz,
  labels text[] not null default '{}',
  attachments jsonb not null default '[]',   -- [{name, mime, size}]
  handled text check (handled is null or handled in ('payslip', 'policy', 'rota', 'timesheet')),
  handled_note text,
  needs boolean,                             -- null until Claude's read it
  why text,
  tag text,
  due date,
  bill jsonb,
  triaged_at timestamptz,
  triage_model text,
  cleared_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists mail_items_user_received_idx on public.mail_items (user_id, received_at desc);
alter table public.mail_items enable row level security;
revoke all on public.mail_items from anon, authenticated;
grant all on public.mail_items to service_role;
grant select on public.mail_items to authenticated;
grant update (needs, why, tag, due, bill, triaged_at, triage_model, cleared_at) on public.mail_items to authenticated;
create policy "own mail after two-step" on public.mail_items for select to authenticated
  using (user_id = (select auth.uid()) and coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2');
create policy "own mail: flags and done" on public.mail_items for update to authenticated
  using (user_id = (select auth.uid()) and coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2')
  with check (user_id = (select auth.uid()));

-- Home's Post tile, which shows without two-step: whether it's connected, and counts. Glyn only.
create or replace function public.mail_home()
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select case when not exists (select 1 from public.profiles where id = (select auth.uid()) and role = 'owner') then null
  else json_build_object(
    'linked', exists (select 1 from public.mail_link where id = 1 and refresh_token is not null),
    'status', (select l.status from public.mail_link l where l.id = 1 and l.refresh_token is not null),
    'synced_at', (select l.synced_at from public.mail_link l where l.id = 1),
    'needs', (select count(*) from public.mail_items m where m.user_id = (select auth.uid()) and m.needs and m.cleared_at is null),
    'waiting', (select count(*) from public.mail_items m where m.user_id = (select auth.uid()) and m.triaged_at is null),
    'total', (select count(*) from public.mail_items m where m.user_id = (select auth.uid()))
  ) end;
$$;
revoke all on function public.mail_home() from public, anon;
grant execute on function public.mail_home() to authenticated;

-- Shifts from JLI's rota emails ("Your Shift Schedule - Week N"): work (start, end, lunch), holiday or off.
create table if not exists public.work_shifts (
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  kind text not null check (kind in ('work', 'holiday', 'off')),
  start_time text check (start_time is null or start_time ~ '^\d{2}:\d{2}$'),
  end_time text check (end_time is null or end_time ~ '^\d{2}:\d{2}$'),
  lunch_mins integer check (lunch_mins is null or lunch_mins between 0 and 240),
  note text,
  week integer,
  source_id text,
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);
alter table public.work_shifts enable row level security;
revoke all on public.work_shifts from anon, authenticated;
grant all on public.work_shifts to service_role;
grant select on public.work_shifts to authenticated;
create policy "own shifts" on public.work_shifts for select to authenticated
  using (user_id = (select auth.uid()));

-- Done for you: each thing Vaulted changed by itself, once (ref), with what Undo needs.
create table if not exists public.auto_done (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  ref text not null check (char_length(ref) between 3 and 200),
  kind text not null check (kind in ('price', 'bill', 'todo', 'policy', 'payslip', 'shifts')),
  title text not null check (char_length(title) between 1 and 200),
  detail text check (detail is null or char_length(detail) <= 500),
  undo jsonb,
  at timestamptz not null default now(),
  undone_at timestamptz,
  unique (user_id, ref)
);
create index if not exists auto_done_user_at_idx on public.auto_done (user_id, at desc);
alter table public.auto_done enable row level security;
revoke all on public.auto_done from anon, authenticated;
grant all on public.auto_done to service_role;
grant select, insert, update, delete on public.auto_done to authenticated;
create policy "own done for you" on public.auto_done for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- The scheduler's key for the inbox function (the payslip password and the timesheet token sit beside it).
insert into public.inbox_config (key, value) values ('cron_key', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (key) do nothing;

-- Every 30 minutes, at 7 and 37 past, while Gmail's connected.
select cron.schedule('mail-sync', '7,37 * * * *', $cron$
  select net.http_post(
    url := 'https://yfbarahnwcrwewtpithb.supabase.co/functions/v1/inbox',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-key', (select value from public.inbox_config where key = 'cron_key')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 120000
  )
  where exists (select 1 from public.mail_link where id = 1 and refresh_token is not null and status = 'ok');
$cron$);
