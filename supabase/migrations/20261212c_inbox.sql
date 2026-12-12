-- Vaulted v1.45.0: documents from Glyn's email. (Applied as inbox.)
--
-- A Google script on Glyn's Gmail (scripts/vaulted-inbox.gs, pasted into his Apps Script project) posts
-- payslip PDFs from Xero and PDFs from his policy providers to the inbox edge function. Xero locks
-- payslips with a password: the function unlocks them, keeps each PDF in the private "inbox" bucket
-- (<Glyn's id>/<item id>.pdf) and lists it here. Glyn's phone saves payslips by itself (then removes the
-- file) and lists policy documents under "To check", where he approves or dismisses them.
--
-- inbox_config holds the script's key and the payslip password: server only, filled in by hand with
-- SQL (never in this file or the app).

create table if not exists public.inbox_config (
  key text primary key,                      -- 'inbox_key' | 'payslip_password'
  value text not null,
  updated_at timestamptz not null default now()
);
alter table public.inbox_config enable row level security;
revoke all on public.inbox_config from anon, authenticated;
grant all on public.inbox_config to service_role;

create table if not exists public.inbox_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('payslip', 'policy')),
  source_id text not null,                   -- Gmail message id + ":" + the attachment's place: each once
  from_name text,
  from_addr text,
  subject text,
  received_at timestamptz,
  file_path text,                            -- in the inbox bucket (null when it couldn't be opened)
  file_name text,
  size integer,
  status text not null default 'new' check (status in ('new', 'done', 'dismissed', 'error')),
  note text,                                 -- why it can't be used (a password that didn't open it, say)
  created_at timestamptz not null default now(),
  done_at timestamptz,
  unique (user_id, source_id)
);
create index if not exists inbox_items_status_idx on public.inbox_items (user_id, status);
alter table public.inbox_items enable row level security;
revoke all on public.inbox_items from anon, authenticated;
grant select, update on public.inbox_items to authenticated;
grant all on public.inbox_items to service_role;
create policy "own inbox" on public.inbox_items for select to authenticated
  using (user_id = (select auth.uid()));
create policy "own inbox: mark" on public.inbox_items for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- The PDFs: private, read and removed by their owner; only the function adds them.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('inbox', 'inbox', false, 20971520, array['application/pdf'])
on conflict (id) do nothing;
create policy "inbox: read own" on storage.objects for select to authenticated
  using (bucket_id = 'inbox' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "inbox: remove own" on storage.objects for delete to authenticated
  using (bucket_id = 'inbox' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- To-do jobs can tick themselves from a payment (Glyn confirms each): who's paid for the job. pay_key is
-- the payee as Vaulted groups Monzo payments (txKey: "dd:…", "m:<merchant>", "n:<name>").
alter table public.todo_jobs add column if not exists pay_key text, add column if not exists pay_name text;

notify pgrst, 'reload schema';
