-- Vaulted v1.38.1: Car — the fuel price from Fuel Finder (the government's live fuel prices), for the
-- station picked on the Car page. (Applied as car_fuel.)
--
-- The car function keeps the Fuel Finder keys in car_config and the station and its latest price on the
-- car's row. A new price also becomes car_links.fuel_price, which the costs use. car_home now includes
-- the station and price for the page, and the scheduler also runs while a station is picked.
-- Safe to run again.

alter table public.car_links add column if not exists ff_node text;            -- the station (Fuel Finder's node_id)
alter table public.car_links add column if not exists ff_station jsonb;        -- {name, brand, postcode}
alter table public.car_links add column if not exists ff_fuel text not null default 'E10';
alter table public.car_links add column if not exists ff_price numeric(6, 1);  -- pence a litre
alter table public.car_links add column if not exists ff_price_at timestamptz; -- when the station last changed it
alter table public.car_links add column if not exists ff_checked_at timestamptz;
alter table public.car_links add column if not exists ff_error text;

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
    'tank_l', l.tank_l,
    'fuel_finder', case when l.ff_node is not null then jsonb_build_object(
      'station', l.ff_station, 'fuel', l.ff_fuel, 'price', l.ff_price, 'price_at', l.ff_price_at,
      'checked_at', l.ff_checked_at, 'problem', left(l.ff_error, 160)) end
  );
end
$$;
revoke all on function public.car_home() from public, anon;
grant execute on function public.car_home() to authenticated;

-- Every 4 hours while the car's connected, DVLA is set up or a station's picked.
select cron.schedule('car-poll', '17 */4 * * *', $cron$
  select net.http_post(
    url := 'https://yfbarahnwcrwewtpithb.supabase.co/functions/v1/car',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-key', (select value from public.car_config where key = 'cron_key')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 120000
  )
  where exists (select 1 from public.car_links where (vehicle_id is not null and status = 'ok') or reg is not null or ff_node is not null)
    and exists (select 1 from public.car_config where key = 'cron_key');
$cron$);

notify pgrst, 'reload schema';
