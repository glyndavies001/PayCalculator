-- Vaulted v1.47.0: car_history also gives each reading's place, for the Car page's drives:
-- [epoch seconds, odometer km, fuel %, fuel litres, lat, lng, at home (Kia's own flag)], oldest first.
-- lat/lng only come with Smartcar's location permission. The first four are as before, so older apps still work.
create or replace function public.car_history(p_days int default 400)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  res jsonb;
begin
  if public.car_member() is null then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_array(extract(epoch from r.at)::bigint, r.odometer_km, r.fuel_pct, r.fuel_l, r.lat, r.lng, r.data -> 'at_home') order by r.at), '[]'::jsonb)
    into res
    from (
      select at, odometer_km, fuel_pct, fuel_l, lat, lng, data
        from public.car_readings
       where at >= now() - make_interval(days => least(greatest(coalesce(p_days, 400), 1), 800))
         and (odometer_km is not null or fuel_pct is not null or fuel_l is not null)
       order by at desc
       limit 6000
    ) r;
  return res;
end
$$;
