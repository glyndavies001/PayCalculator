-- Vaulted v1.49.0: timesheets straight from email, with no secret. (Applied as timesheet_emails.)
--
-- Before: the inbox function posted each JLI timesheet email to /api/timesheet (Vercel, TIMESHEET_SECRET), where
-- Claude read it into a Redis queue that Glyn's phone checked every minute with the secret. Now the inbox function
-- keeps the email here, and Glyn's phone has Claude read it (through /api/claude) and adds the days, like payslips.

create table if not exists public.timesheet_emails (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  gmail_id text not null,
  subject text,
  received_at timestamptz,
  body text not null,                        -- the email's text, for Claude's read on the phone
  status text not null default 'new' check (status in ('new', 'done', 'error')),
  note text,                                 -- why it couldn't be read
  created_at timestamptz not null default now(),
  done_at timestamptz,
  unique (user_id, gmail_id)
);
alter table public.timesheet_emails enable row level security;
revoke all on public.timesheet_emails from anon, authenticated;
grant select, update on public.timesheet_emails to authenticated;
grant all on public.timesheet_emails to service_role;
create policy "own timesheet emails" on public.timesheet_emails for select to authenticated
  using (user_id = (select auth.uid()));
create policy "own timesheet emails: mark" on public.timesheet_emails for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Advisor tidy (19 Dec 2026). These already ran once per query; now written the way the linter recognises.
alter policy "own bank data after two-step" on public.bank_flex
  using (user_id = (select auth.uid()) and ((select auth.jwt()) ->> 'aal') = 'aal2');
alter policy "own bank data after two-step" on public.bank_flex_tx
  using (user_id = (select auth.uid()) and ((select auth.jwt()) ->> 'aal') = 'aal2');
alter policy "own mail after two-step" on public.mail_items
  using (user_id = (select auth.uid()) and coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2');
alter policy "own mail: flags and done" on public.mail_items
  using (user_id = (select auth.uid()) and coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2')
  with check (user_id = (select auth.uid()));
alter policy "app_errors add own" on public.app_errors
  with check (user_id = (select auth.uid()));

-- Foreign keys without an index (tiny tables; for tidiness).
create index if not exists cal_links_owner_id_idx on public.cal_links (owner_id);
create index if not exists car_links_owner_id_idx on public.car_links (owner_id);
create index if not exists mail_link_owner_id_idx on public.mail_link (owner_id);

notify pgrst, 'reload schema';
