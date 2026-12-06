-- Vaulted v1.39.0: Car — what's paid from the Car pot (Monzo), and Fuel Finder's price over time.
-- (Applied as car_pot and car_pot_prices.)
--
-- Monzo doesn't list a card payment taken straight from a pot under the joint account, but each pot has an
-- account of its own whose list does: the station, the exact amount and when. The bank function reads the
-- Car pot's account (each morning, and when the Car page asks) and keeps its payments and moves here;
-- car_home hands them to the Car page for both of you (it's a joint pot). Fuel Finder's price for the
-- picked station is kept each time it changes, so a fill-up's litres can be worked out at that day's price.
-- Server-only tables: nobody reads them from the apps except through car_home.
-- Safe to run again.

create table if not exists public.car_pot_tx (
  tx_id text primary key,
  at timestamptz not null,                     -- when it was paid (Monzo's created)
  amount bigint not null,                      -- pence, the pot's side: negative = out of the pot, positive = into it
  kind text not null,                          -- fuel | spend (card payments; a refund is positive) | in | out (moves)
  merchant text,                               -- the station or shop, as Monzo names it
  place text,                                  -- Monzo's short address ("London Road, Pembroke Dock SA72 6DS")
  postcode text,
  payer text,                                  -- owner | partner: whose card, when Monzo says
  scheduled boolean not null default false,    -- a standing order into the pot
  pending boolean not null default false,      -- not settled yet (a pay-at-pump hold can change)
  updated_at timestamptz not null default now()
);
create index if not exists car_pot_tx_at_idx on public.car_pot_tx (at desc);
alter table public.car_pot_tx enable row level security;
revoke all on public.car_pot_tx from anon, authenticated;
grant all on public.car_pot_tx to service_role;

create table if not exists public.car_fuel_prices (
  at timestamptz primary key,                  -- when the station changed its price (Fuel Finder's time)
  pence numeric(6, 1) not null,
  node text,
  fuel text
);
alter table public.car_fuel_prices enable row level security;
revoke all on public.car_fuel_prices from anon, authenticated;
grant all on public.car_fuel_prices to service_role;

-- The Car pot: the joint account's pot called "Car". Its own account comes from the details Monzo sends
-- with a top-up (kept in bank_hook_inbox). The bank function looks again if either is missing.
insert into public.bank_config (key, value)
select 'car_pot', p.pot_id
  from public.bank_pots p
  join public.bank_accounts a on a.user_id = p.user_id and a.account_id = p.account_id
 where a.type = 'uk_retail_joint' and lower(trim(p.name)) = 'car' and not p.deleted
 order by p.updated_at desc
 limit 1
on conflict (key) do nothing;
insert into public.bank_config (key, value)
select 'car_pot_account', h.meta -> 'metadata' ->> 'pot_account_id'
  from public.bank_hook_inbox h
 where h.pot_id = (select value from public.bank_config where key = 'car_pot')
   and (h.meta -> 'metadata' ->> 'pot_account_id') ~ '^acc_[A-Za-z0-9]+$'
 order by h.received_at desc
 limit 1
on conflict (key) do nothing;

-- Each new price the car function saves for the station is kept, from when the station changed it
-- (applied as car_pot_prices).
create or replace function public.car_links_price_history() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.ff_price is not null and (old.ff_price is distinct from new.ff_price or old.ff_price_at is distinct from new.ff_price_at) then
    insert into public.car_fuel_prices (at, pence, node, fuel)
    values (least(coalesce(new.ff_price_at, now()), now()), new.ff_price, new.ff_node, new.ff_fuel)
    on conflict (at) do nothing;
  end if;
  return null;
end $$;
drop trigger if exists car_links_price_history on public.car_links;
create trigger car_links_price_history after update of ff_price, ff_price_at on public.car_links
  for each row execute function public.car_links_price_history();
revoke all on function public.car_links_price_history() from public, anon, authenticated;

-- The price picked so far starts the history.
insert into public.car_fuel_prices (at, pence, node, fuel)
select coalesce(ff_price_at, ff_checked_at, now()), ff_price, ff_node, ff_fuel
  from public.car_links
 where id = 1 and ff_price is not null
on conflict (at) do nothing;

create or replace function public.car_home()
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  me text := public.car_member();
  l public.car_links%rowtype;
  owner_uid uuid;
  month_start timestamptz := date_trunc('month', now() at time zone 'Europe/London') at time zone 'Europe/London';
  start_km numeric;
  now_km numeric;
  costs jsonb;
  dates jsonb;
  pot record;
  pot_json jsonb;
  prices jsonb;
begin
  if me is null then return null; end if;
  select * into l from public.car_links where id = 1;
  select id into owner_uid from public.profiles where role = 'owner' limit 1;
  -- Miles this month: from the last reading before the month began (else the month's first).
  select odometer_km into start_km from public.car_readings
   where at < month_start and odometer_km is not null order by at desc limit 1;
  if start_km is null then
    select odometer_km into start_km from public.car_readings
     where at >= month_start and odometer_km is not null order by at asc limit 1;
  end if;
  select odometer_km into now_km from public.car_readings where odometer_km is not null order by at desc limit 1;
  -- The running costs, a month each: the newest live policy of each kind. Car finance only when it's
  -- for the car (not a phone or a loan).
  with p as (
    select distinct on (k) k, monthly
      from (
        select case kind when 'car' then 'insurance' when 'finance' then 'finance' when 'cartax' then 'tax' when 'breakdown' then 'breakdown' end as k,
               case price_period when 'month' then price when 'year' then round(price / 12, 2) end as monthly,
               end_date
          from public.policies
         where user_id = owner_uid and not archived and price is not null and price > 0
           and (kind in ('car', 'cartax', 'breakdown')
                or (kind = 'finance' and (coalesce(name, '') || ' ' || coalesce(provider, '')) ~* '(kia|sportage|hyundai capital|\mcar\M)'))
      ) x
     where k is not null and monthly is not null
     order by k, end_date desc nulls last
  )
  select coalesce(jsonb_object_agg(k, monthly), '{}'::jsonb) into costs from p;
  select jsonb_build_object(
    'mot', (select end_date from public.policies where user_id = owner_uid and not archived and kind = 'mot' order by end_date desc nulls last limit 1),
    'tax', (select end_date from public.policies where user_id = owner_uid and not archived and kind = 'cartax' order by end_date desc nulls last limit 1)
  ) into dates;
  -- The Car pot (v1.39.0): its balance and what's gone in and out of it, [epoch s, pence, kind, merchant,
  -- postcode, payer, scheduled, pending, place], oldest first. Only once the bank function has read it.
  select p.name, p.balance, p.updated_at into pot
    from public.bank_pots p
   where p.pot_id = (select value from public.bank_config where key = 'car_pot') and not p.deleted
   order by p.updated_at desc
   limit 1;
  if found and exists (select 1 from public.bank_config where key = 'car_pot_since') then
    pot_json := jsonb_build_object(
      'name', pot.name, 'balance', pot.balance, 'at', pot.updated_at,
      'since', (select value from public.bank_config where key = 'car_pot_since'),
      'read_at', (select value from public.bank_config where key = 'car_pot_read_at'),
      'tx', coalesce((select jsonb_agg(jsonb_build_array(extract(epoch from t.at)::bigint, t.amount, t.kind, t.merchant, t.postcode, t.payer, t.scheduled, t.pending, t.place) order by t.at)
                        from public.car_pot_tx t where t.at > now() - interval '400 days'), '[]'::jsonb));
  end if;
  -- Fuel Finder's price for the station, each time it changed: [epoch s, pence], oldest first.
  select coalesce(jsonb_agg(jsonb_build_array(extract(epoch from f.at)::bigint, f.pence) order by f.at), '[]'::jsonb)
    into prices
    from public.car_fuel_prices f where f.at > now() - interval '400 days';
  return jsonb_build_object(
    'role', me,
    'linked', l.vehicle_id is not null,
    'status', l.status,
    'make', l.make, 'model', l.model, 'year', l.year,
    'linked_at', l.linked_at,
    'last_poll_at', l.last_poll_at,
    'problem', left(l.last_error, 160),
    'latest', l.latest,
    'latest_at', l.latest_at,
    'month_km', case when now_km is not null and start_km is not null then greatest(now_km - start_km, 0) end,
    'reg', l.reg,
    'dvla', l.dvla,
    'dvla_at', l.dvla_at,
    'policy_dates', dates,
    'costs', costs,
    'fuel_price', l.fuel_price,
    'tank_l', l.tank_l,
    'fuel_finder', case when l.ff_node is not null then jsonb_build_object(
      'station', l.ff_station, 'fuel', l.ff_fuel, 'price', l.ff_price, 'price_at', l.ff_price_at,
      'checked_at', l.ff_checked_at, 'problem', left(l.ff_error, 160)) end,
    'pot', pot_json,
    'prices', prices
  );
end
$$;
revoke all on function public.car_home() from public, anon;
grant execute on function public.car_home() to authenticated;

notify pgrst, 'reload schema';
