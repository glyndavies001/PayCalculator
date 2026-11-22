-- Vaulted v1.25.0: a temporary Vinted page (Glyn only). Games for sale and the offers on them;
-- an offer can cover several games (a bundle). Applied with the Supabase tool.
-- When finished with it: drop table public.vinted_offers; drop table public.vinted_items;
create table if not exists public.vinted_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  asking numeric(10,2) not null check (asking >= 0),
  lowest numeric(10,2) check (lowest is null or lowest >= 0),
  created_at timestamptz not null default now()
);
create index if not exists vinted_items_user_idx on public.vinted_items (user_id);
alter table public.vinted_items enable row level security;
create policy "own Vinted games" on public.vinted_items for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create table if not exists public.vinted_offers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  item_ids uuid[] not null check (cardinality(item_ids) > 0),
  buyer text not null default '',
  amount numeric(10,2) not null check (amount >= 0),
  status text not null default 'open' check (status in ('open', 'accepted', 'declined')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index if not exists vinted_offers_user_idx on public.vinted_offers (user_id);
alter table public.vinted_offers enable row level security;
create policy "own Vinted offers" on public.vinted_offers for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
