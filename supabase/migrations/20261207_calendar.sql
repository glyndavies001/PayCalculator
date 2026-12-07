-- Vaulted v1.40.0: live car updates (Smartcar's webhook) and Google Calendar. (Applied as calendar.)
--
-- The car: when Smartcar's webhook last delivered (car_links.hook_at). While it's delivering, the car
-- function stops asking Smartcar itself.
--
-- Google Calendar (Glyn only): the calendar function holds the Google app's keys and his sign-in
-- (cal_config and cal_links, server only). Every 30 minutes, and when the Calendar page opens, it reads
-- the next two weeks from the calendars he picks and keeps them in cal_links.events, which Home's tile
-- reads through cal_home(). It also makes a calendar called "Vaulted" in his Google account and writes
-- his reminders, paydays, policy renewals, MOT and car tax into it; cal_pushed remembers which Google
-- event is which, so each one is changed in place rather than added again. Only the owner
-- (profiles.role = 'owner') can read any of it: Hollie's login gets nothing.
-- Safe to run again.

alter table public.car_links add column if not exists hook_at timestamptz;   -- Smartcar's webhook, last delivery

-- The function's settings: the Google app's Client ID and secret (saved from the app), and the
-- scheduler's key.
create table if not exists public.cal_config (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
insert into public.cal_config (key, value)
values ('cron_key', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

-- The sign-in: one row (id 1). calendars = every calendar in his list, with the ones the page shows
-- (on); events = the next two weeks from those, tidied (see the calendar function).
create table if not exists public.cal_links (
  id int primary key default 1 check (id = 1),
  owner_id uuid references auth.users (id) on delete set null,
  email text,                        -- the Google account (its main calendar's id)
  access_token text,
  refresh_token text,
  access_expires timestamptz,
  scope text,
  pending_state text unique,         -- a sign-in in progress
  pending_at timestamptz,
  consented_at timestamptz,          -- the latest sign-in
  linked_at timestamptz,             -- the first
  status text,                       -- ok | reauth
  last_error text,
  refresh_lock timestamptz,
  vaulted_cal text,                  -- Google's id for the "Vaulted" calendar
  calendars jsonb not null default '[]'::jsonb,
  calendars_at timestamptz,
  events jsonb not null default '[]'::jsonb,
  events_at timestamptz,
  pushed_at timestamptz,
  updated_at timestamptz not null default now()
);

-- What Vaulted has put in the Vaulted calendar: key = payday:2026-12-29, policy:<id>:act, car:mot:end…
create table if not exists public.cal_pushed (
  key text primary key,
  family text not null,              -- payday | policy | car
  cal text not null,                 -- the calendar it went into
  event_id text not null,
  hash text not null,                -- of its title, day and reminder: unchanged means leave it be
  day date not null,
  updated_at timestamptz not null default now()
);

-- Server only: RLS on, no policies. The app reads through cal_home().
alter table public.cal_config enable row level security;
alter table public.cal_links enable row level security;
alter table public.cal_pushed enable row level security;
revoke all on public.cal_config, public.cal_links, public.cal_pushed from anon, authenticated;
grant all on public.cal_config, public.cal_links, public.cal_pushed to service_role;

-- Home's tile and the Calendar page's first look: the sign-in, the calendars (names and colours) and the
-- events kept from the last read. null for anyone but the owner.
create or replace function public.cal_home()
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  l public.cal_links%rowtype;
begin
  if not exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.role = 'owner') then
    return null;
  end if;
  select * into l from public.cal_links where id = 1;
  return jsonb_build_object(
    'linked', l.refresh_token is not null,
    'status', case when l.refresh_token is not null then l.status end,
    'email', l.email,
    'calendars', case when l.refresh_token is not null then (
      select coalesce(jsonb_agg(jsonb_build_object('id', c->>'id', 'name', c->>'name', 'color', c->>'color',
                                                   'on', coalesce((c->>'on')::boolean, false), 'vaulted', coalesce((c->>'vaulted')::boolean, false))), '[]'::jsonb)
        from jsonb_array_elements(coalesce(l.calendars, '[]'::jsonb)) c) else '[]'::jsonb end,
    'events', case when l.refresh_token is not null then coalesce(l.events, '[]'::jsonb) else '[]'::jsonb end,
    'events_at', l.events_at,
    'pushed_at', l.pushed_at,
    'problem', left(l.last_error, 160)
  );
end;
$$;
revoke all on function public.cal_home() from public, anon;
grant execute on function public.cal_home() to authenticated;

-- Every 30 minutes while Google is signed in: read the next two weeks again.
select cron.schedule('calendar-refresh', '3,33 * * * *', $cron$
  select net.http_post(
    url := 'https://yfbarahnwcrwewtpithb.supabase.co/functions/v1/calendar',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-key', (select value from public.cal_config where key = 'cron_key')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 60000
  )
  where exists (select 1 from public.cal_links where refresh_token is not null and status = 'ok')
    and exists (select 1 from public.cal_config where key = 'cron_key');
$cron$);

notify pgrst, 'reload schema';
