-- Monzo Flex (Vaulted v1.32.0). Monzo lists Flex as an account of its own (type uk_monzo_flex), though
-- its API docs don't mention it. The bank function keeps what Monzo says about it here: the Flex
-- account's balance and the accounts listed with it (bank_flex), and Flex's own transactions, the
-- purchases put on Flex and the repayments (bank_flex_tx). Read-only for the app, own rows, two-step.

create table if not exists public.bank_flex (
  user_id uuid primary key references auth.users(id) on delete cascade,
  account_id text,
  balance bigint,                 -- pence, as Monzo's /balance gives it for the Flex account
  info jsonb,                     -- what Monzo returned: the account, its balance fields, the backing loans
  updated_at timestamptz not null default now()
);

create table if not exists public.bank_flex_tx (
  user_id uuid not null references auth.users(id) on delete cascade,
  tx_id text not null,
  account_id text not null,
  created timestamptz not null,
  settled timestamptz,
  amount bigint not null,         -- pence, negative = spent on Flex
  description text,
  merchant text,
  category text,
  scheme text,
  notes text,
  metadata jsonb,                 -- Monzo's metadata for it (plan details, when there are any)
  raw jsonb,                      -- the transaction as Monzo sent it (merchant cut down)
  updated_at timestamptz not null default now(),
  primary key (user_id, tx_id)
);
create index if not exists bank_flex_tx_recent_idx on public.bank_flex_tx (user_id, created desc);

alter table public.bank_flex enable row level security;
alter table public.bank_flex_tx enable row level security;
revoke all on public.bank_flex, public.bank_flex_tx from anon, authenticated;
grant select on public.bank_flex, public.bank_flex_tx to authenticated;

drop policy if exists "own bank data after two-step" on public.bank_flex;
create policy "own bank data after two-step" on public.bank_flex for select to authenticated
  using (user_id = (select auth.uid()) and (select auth.jwt() ->> 'aal') = 'aal2');
drop policy if exists "own bank data after two-step" on public.bank_flex_tx;
create policy "own bank data after two-step" on public.bank_flex_tx for select to authenticated
  using (user_id = (select auth.uid()) and (select auth.jwt() ->> 'aal') = 'aal2');

grant all on public.bank_flex, public.bank_flex_tx to service_role;

notify pgrst, 'reload schema';
