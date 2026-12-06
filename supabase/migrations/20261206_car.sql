-- Vaulted v1.38.0: Car — the Kia Sportage through Smartcar (read-only), and its tax and MOT from DVLA.
-- (Applied as car.)
--
-- The car function holds the Smartcar app's keys, the car's connection and the DVLA key (car_config and
-- car_links, server only). Every 4 hours, and when the Car page asks (at most every 30 minutes), it reads
-- the car's latest signals from Smartcar and keeps a reading whenever the car has reported in since the
-- last one (car_readings). A 2023 Sportage only reports after a drive, so readings come a few times a day.
-- Once a day it asks DVLA for the tax and MOT. It's a shared car: anyone in the household (a profiles row)
-- reads it all through the functions below; only the owner changes the setup, with two-step.
-- Safe to run again.

-- The function's settings: the scheduler's key, the Smartcar app's keys and its short-lived app token,
-- and the DVLA key.
create table if not exists public.car_config (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
insert into public.car_config (key, value)
values ('cron_key', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

-- The car: one row for the household (id 1). Its Smartcar connection, the latest reading, the number
-- plate and DVLA's answer, the fuel price and tank size set on the Car page, and the Smartcar calls made
-- this month (the free plan has a monthly allowance per car).
create table if not exists public.car_links (
  id int primary key default 1 check (id = 1),
  owner_id uuid references auth.users (id) on delete set null,   -- who connected it
  sc_user_id text,                   -- Smartcar's id for the account that connected the car
  vehicle_id text,                   -- Smartcar's id for the car
  make text,
  model text,
  year int,
  powertrain text,
  permissions text[],
  pending_state text unique,         -- a Connect in progress
  pending_at timestamptz,
  linked_at timestamptz,
  status text,                       -- ok | reauth
  last_poll_at timestamptz,          -- when Smartcar was last asked
  last_error text,
  latest jsonb,                      -- the latest reading, tidied (see the car function)
  latest_at timestamptz,             -- when the car last reported in
  calls_month text,                  -- YYYY-MM the count is for
  calls int not null default 0,
  reg text,                          -- number plate, for DVLA
  dvla jsonb,                        -- {taxStatus, taxDue, motStatus, motDue, make, colour, …}
  dvla_at timestamptz,
  dvla_error text,
  fuel_price numeric(6, 3),          -- £ a litre
  tank_l numeric(5, 1),              -- litres, when set by hand
  updated_at timestamptz not null default now()
);

-- A reading each time the car reports in: at = when it reported (Smartcar's oemUpdatedAt).
create table if not exists public.car_readings (
  at timestamptz primary key,
  fetched_at timestamptz not null default now(),
  odometer_km numeric(10, 1),
  fuel_pct numeric(5, 1),
  fuel_l numeric(6, 2),
  range_km numeric(7, 1),
  lat double precision,
  lng double precision,
  locked boolean,
  data jsonb not null default '{}'::jsonb   -- the rest: tyres, oil, 12V battery, warnings, doors…
);

-- Server only: RLS on, no policies. The app reads through the functions below.
alter table public.car_config enable row level security;
alter table public.car_links enable row level security;
alter table public.car_readings enable row level security;
revoke all on public.car_config, public.car_links, public.car_readings from anon, authenticated;
grant all on public.car_config, public.car_links, public.car_readings to service_role;

-- The caller's role if they're in the household ('owner' or 'partner'), else null.
create or replace function public.car_member()
returns text
language sql stable security definer
set search_path = public
as $$
  select p.role from public.profiles p where p.id = (select auth.uid())
$$;
revoke all on function public.car_member() from public, anon, authenticated;

-- The Car page and Home's tile: the connection, the latest reading, miles this month, DVLA's answer, the
-- MOT and tax dates from Policies (for until DVLA is set up), the running costs a month from Policies
-- (insurance, car finance, tax, breakdown), and the fuel price and tank size.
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
    'tank_l', l.tank_l
  );
end
$$;

-- The readings for the charts and sums: [epoch seconds, odometer km, fuel %, fuel litres], oldest first.
create or replace function public.car_history(p_days int default 400)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  res jsonb;
begin
  if public.car_member() is null then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_array(extract(epoch from r.at)::bigint, r.odometer_km, r.fuel_pct, r.fuel_l) order by r.at), '[]'::jsonb)
    into res
    from (
      select at, odometer_km, fuel_pct, fuel_l
        from public.car_readings
       where at >= now() - make_interval(days => least(greatest(coalesce(p_days, 400), 1), 800))
         and (odometer_km is not null or fuel_pct is not null or fuel_l is not null)
       order by at desc
       limit 6000
    ) r;
  return res;
end
$$;

-- The fuel price (£ a litre) and the tank size (litres, or null to work it out), from the Car page.
create or replace function public.car_set_prefs(p_price numeric, p_tank numeric)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
begin
  if public.car_member() is null then raise exception 'household only' using errcode = '42501'; end if;
  if p_price is not null and (p_price < 0.5 or p_price > 3.5) then raise exception 'bad price'; end if;
  if p_tank is not null and (p_tank < 20 or p_tank > 150) then raise exception 'bad tank'; end if;
  insert into public.car_links (id, fuel_price, tank_l, updated_at)
  values (1, round(p_price, 3), round(p_tank, 1), now())
  on conflict (id) do update set fuel_price = excluded.fuel_price, tank_l = excluded.tank_l, updated_at = now();
  return jsonb_build_object('fuel_price', round(p_price, 3), 'tank_l', round(p_tank, 1));
end
$$;

revoke all on function public.car_home(), public.car_history(int), public.car_set_prefs(numeric, numeric) from public, anon;
grant execute on function public.car_home(), public.car_history(int), public.car_set_prefs(numeric, numeric) to authenticated;

-- Every 4 hours while the car's connected or DVLA is set up: the latest from Smartcar, and DVLA once a day.
select cron.schedule('car-poll', '17 */4 * * *', $cron$
  select net.http_post(
    url := 'https://yfbarahnwcrwewtpithb.supabase.co/functions/v1/car',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-key', (select value from public.car_config where key = 'cron_key')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 60000
  )
  where exists (select 1 from public.car_links where (vehicle_id is not null and status = 'ok') or reg is not null)
    and exists (select 1 from public.car_config where key = 'cron_key');
$cron$);

notify pgrst, 'reload schema';
