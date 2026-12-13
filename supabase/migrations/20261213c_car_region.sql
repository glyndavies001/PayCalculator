-- Vaulted v1.47.2: the car scheduler calls the car function in London, like the page does. Fuel Finder only
-- answers from the UK, and otherwise Supabase picks the region for each call itself (forceFunctionRegion pins it).
select cron.schedule('car-poll', '17 */4 * * *', $cron$
  select net.http_post(
    url := 'https://yfbarahnwcrwewtpithb.supabase.co/functions/v1/car?forceFunctionRegion=eu-west-2',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-key', (select value from public.car_config where key = 'cron_key')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 120000
  )
  where exists (select 1 from public.car_links where (vehicle_id is not null and status = 'ok') or reg is not null or ff_node is not null)
    and exists (select 1 from public.car_config where key = 'cron_key');
$cron$);
