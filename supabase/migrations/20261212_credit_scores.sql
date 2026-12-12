-- Vaulted v1.43.0: credit scores (Finance → Overview), each person's own.
--
-- credit_scores: one score from one agency on one day: TransUnion (out of 710), Equifax (1000) or
--   Experian (1250), read by Claude from a screenshot or a credit report, or typed in. One per person,
--   agency and day (adding the same day again replaces it).
-- Private: each login reads and changes only its own rows (Hollie's and Glyn's are separate).
-- Safe to run more than once.

create table if not exists public.credit_scores (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  agency text not null check (agency in ('transunion', 'equifax', 'experian')),
  score integer not null check (score between 0 and 2000),
  out_of integer check (out_of is null or out_of between 1 and 2000),
  on_date date not null,
  source text check (source is null or source in ('screenshot', 'report', 'typed')),
  created_at timestamptz not null default now(),
  unique (user_id, agency, on_date)
);

alter table public.credit_scores enable row level security;
drop policy if exists "own rows" on public.credit_scores;
create policy "own rows" on public.credit_scores for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

notify pgrst, 'reload schema';
