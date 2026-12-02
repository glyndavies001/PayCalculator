-- Vaulted v1.36.0: Spotify, Glyn's listening stats. (Applied as spotify.)
--
-- The spotify edge function holds the Spotify app's keys and Glyn's sign-in (spotify_config and
-- spotify_links, server only). Every 30 minutes it saves his recent plays into spotify_plays (Spotify
-- only ever gives the last 50), with each track's name in spotify_tracks. His full history, from
-- Spotify's "Extended streaming history" download, goes in through spotify_import (source 'i').
-- Only the owner (profiles.role = 'owner', which nobody can change from the apps) can read any of it,
-- and only through the functions below: every table is server only, so Hollie's login gets nothing.
-- Safe to run again.

-- The function's settings: the Spotify app's keys (saved from the app) and the scheduler's key.
create table if not exists public.spotify_config (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
insert into public.spotify_config (key, value)
values ('cron_key', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

-- The sign-in. Spotify's refresh tokens stop working 6 months after the sign-in (consented_at).
create table if not exists public.spotify_links (
  user_id uuid primary key references auth.users (id) on delete cascade,
  spotify_id text,
  spotify_name text,
  access_token text,
  refresh_token text,
  access_expires timestamptz,
  scope text,
  pending_state text unique,
  pending_at timestamptz,
  consented_at timestamptz,          -- the latest sign-in
  linked_at timestamptz,             -- the first
  status text,                       -- ok | reauth
  last_poll_at timestamptz,
  last_error text,
  refresh_lock timestamptz
);

-- One row per track: its Spotify id, or "l:..." for a local file. Names as in Spotify's history files
-- (the artist is the album's artist), with a picture once Spotify has been asked for one.
create table if not exists public.spotify_tracks (
  user_id uuid not null references auth.users (id) on delete cascade,
  track_key text not null,
  track text,
  artist text,
  album text,
  artist_id text,
  image text,
  checked_at timestamptz,
  primary key (user_id, track_key)
);
create index if not exists spotify_tracks_artist_idx on public.spotify_tracks (user_id, artist);

-- Plays of 30 seconds or more. source 'i' = the history download (played_at = when it stopped,
-- ms = time played); 'l' = logged from Spotify's recently played (ms = the track's length).
create table if not exists public.spotify_plays (
  user_id uuid not null references auth.users (id) on delete cascade,
  played_at timestamptz not null,
  track_key text not null,
  source text not null check (source in ('i', 'l')),
  ms integer not null,
  primary key (user_id, played_at, track_key, source)
);

-- Pictures and genres for artists, found once and kept.
create table if not exists public.spotify_artists (
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null,
  artist_id text,
  image text,
  genres text[],
  checked_at timestamptz,
  primary key (user_id, name)
);

-- What the history download covers. Live plays only count after last_at, so nothing counts twice.
create table if not exists public.spotify_history (
  user_id uuid primary key references auth.users (id) on delete cascade,
  plays integer not null default 0,
  first_at timestamptz,
  last_at timestamptz,
  imported_at timestamptz
);

-- Server only: RLS on, no policies. The app reads through the functions below.
alter table public.spotify_config enable row level security;
alter table public.spotify_links enable row level security;
alter table public.spotify_tracks enable row level security;
alter table public.spotify_plays enable row level security;
alter table public.spotify_artists enable row level security;
alter table public.spotify_history enable row level security;
revoke all on public.spotify_config, public.spotify_links, public.spotify_tracks, public.spotify_plays,
  public.spotify_artists, public.spotify_history from anon, authenticated;
grant all on public.spotify_config, public.spotify_links, public.spotify_tracks, public.spotify_plays,
  public.spotify_artists, public.spotify_history to service_role;

-- The caller's id if they're the owner, else null.
create or replace function public.spotify_owner()
returns uuid
language sql stable security definer
set search_path = public
as $$
  select p.id from public.profiles p where p.id = (select auth.uid()) and p.role = 'owner'
$$;
revoke all on function public.spotify_owner() from public, anon, authenticated;

-- Home's tile: linked or not, the latest sign-in (for the 6-month reminder), and this week so far.
create or replace function public.spotify_home()
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  uid uuid := public.spotify_owner();
  wk timestamptz := date_trunc('week', now() at time zone 'Europe/London') at time zone 'Europe/London';
  cut timestamptz;
  st text;
  lk boolean;
  ca timestamptz;
  wms bigint;
  wn int;
begin
  if uid is null then return null; end if;
  select status, refresh_token is not null, consented_at into st, lk, ca from public.spotify_links where user_id = uid;
  select last_at into cut from public.spotify_history where user_id = uid;
  cut := coalesce(cut, '-infinity'::timestamptz);
  select coalesce(sum(ms), 0)::bigint, count(*)::int into wms, wn
    from public.spotify_plays
   where user_id = uid and played_at >= wk and (source = 'i' or played_at > cut);
  return jsonb_build_object('linked', coalesce(lk, false), 'status', st, 'consented_at', ca, 'week_ms', wms, 'week_plays', wn);
end
$$;

-- Listening time by UK day, from p_from to p_to (both included).
create or replace function public.spotify_days(p_from date, p_to date)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  uid uuid := public.spotify_owner();
  cut timestamptz;
  res jsonb;
begin
  if uid is null then return null; end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 400 then return '[]'::jsonb; end if;
  select last_at into cut from public.spotify_history where user_id = uid;
  cut := coalesce(cut, '-infinity'::timestamptz);
  select coalesce(jsonb_agg(jsonb_build_object('day', d, 'ms', ms, 'plays', n) order by d), '[]'::jsonb) into res
    from (
      select (played_at at time zone 'Europe/London')::date as d, sum(ms)::bigint as ms, count(*)::int as n
        from public.spotify_plays
       where user_id = uid and (source = 'i' or played_at > cut)
         and played_at >= (p_from::timestamp at time zone 'Europe/London')
         and played_at < ((p_to + 1)::timestamp at time zone 'Europe/London')
       group by 1
    ) s;
  return res;
end
$$;

-- All time: totals, each year, the top 50 artists (by time) and tracks (by plays).
create or replace function public.spotify_alltime()
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  uid uuid := public.spotify_owner();
  cut timestamptz;
  res jsonb;
begin
  if uid is null then return null; end if;
  select last_at into cut from public.spotify_history where user_id = uid;
  cut := coalesce(cut, '-infinity'::timestamptz);
  with p as materialized (
    select pl.played_at, pl.track_key, pl.ms, coalesce(t.artist, '') as artist
      from public.spotify_plays pl
      left join public.spotify_tracks t on t.user_id = pl.user_id and t.track_key = pl.track_key
     where pl.user_id = uid and (pl.source = 'i' or pl.played_at > cut)
  ),
  tot as (
    select coalesce(sum(ms), 0)::bigint as ms, count(*)::int as plays, count(distinct track_key)::int as tracks,
           count(distinct nullif(artist, ''))::int as artists, min(played_at) as first_at, max(played_at) as last_at
      from p
  ),
  yrs as (
    select extract(year from (played_at at time zone 'Europe/London'))::int as yr, sum(ms)::bigint as ms, count(*)::int as n
      from p group by 1
  ),
  art as (
    select artist, sum(ms)::bigint as ms, count(*)::int as n from p where artist <> ''
     group by artist order by sum(ms) desc limit 50
  ),
  trk as (
    select track_key, sum(ms)::bigint as ms, count(*)::int as n from p
     group by track_key order by count(*) desc, sum(ms) desc limit 50
  )
  select jsonb_build_object(
    'ms', tot.ms, 'plays', tot.plays, 'tracks', tot.tracks, 'artists', tot.artists,
    'first_at', tot.first_at, 'last_at', tot.last_at,
    'history', (select jsonb_build_object('plays', h.plays, 'first_at', h.first_at, 'last_at', h.last_at, 'imported_at', h.imported_at)
                  from public.spotify_history h where h.user_id = uid),
    'years', (select coalesce(jsonb_agg(jsonb_build_object('year', yr, 'ms', ms, 'plays', n) order by yr), '[]'::jsonb) from yrs),
    'top_artists', (select coalesce(jsonb_agg(jsonb_build_object('name', a.artist, 'ms', a.ms, 'plays', a.n,
                                     'image', sa.image, 'genres', sa.genres, 'id', sa.artist_id) order by a.ms desc), '[]'::jsonb)
                      from art a left join public.spotify_artists sa on sa.user_id = uid and sa.name = a.artist),
    'top_tracks', (select coalesce(jsonb_agg(jsonb_build_object('key', k.track_key, 'name', t.track, 'artist', t.artist,
                                    'image', t.image, 'ms', k.ms, 'plays', k.n) order by k.n desc, k.ms desc), '[]'::jsonb)
                     from trk k left join public.spotify_tracks t on t.user_id = uid and t.track_key = k.track_key)
  ) into res
  from tot;
  return res;
end
$$;

-- The history download, a batch at a time from the phone: tracks [{k, t, a, al}] and plays
-- [[ended_at, key, ms], ...]. Plays under 30 seconds are left out, as Spotify doesn't count them.
create or replace function public.spotify_import(p_tracks jsonb, p_plays jsonb)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  uid uuid := public.spotify_owner();
  added int := 0;
  lo timestamptz;
  hi timestamptz;
begin
  if uid is null then raise exception 'owner only' using errcode = '42501'; end if;
  if jsonb_typeof(p_tracks) is distinct from 'array' or jsonb_typeof(p_plays) is distinct from 'array' then raise exception 'bad input'; end if;
  if jsonb_array_length(p_plays) > 5000 or jsonb_array_length(p_tracks) > 5000 then raise exception 'too many'; end if;
  insert into public.spotify_tracks (user_id, track_key, track, artist, album)
  select distinct on (left(e ->> 'k', 64)) uid, left(e ->> 'k', 64), left(e ->> 't', 300), left(e ->> 'a', 300), left(e ->> 'al', 300)
    from jsonb_array_elements(p_tracks) e
   where coalesce(e ->> 'k', '') <> ''
  on conflict (user_id, track_key) do update set
    track = coalesce(spotify_tracks.track, excluded.track),
    artist = coalesce(spotify_tracks.artist, excluded.artist),
    album = coalesce(spotify_tracks.album, excluded.album);
  with x as (
    select (e ->> 0)::timestamptz as at, left(e ->> 1, 64) as k, (e ->> 2)::int as ms
      from jsonb_array_elements(p_plays) e
  ), ins as (
    insert into public.spotify_plays (user_id, played_at, track_key, source, ms)
    select uid, at, k, 'i', ms from x
     where coalesce(k, '') <> '' and ms >= 30000 and at > '2006-01-01' and at < now() + interval '1 day'
    on conflict do nothing
    returning played_at
  )
  select count(*)::int, min(played_at), max(played_at) into added, lo, hi from ins;
  insert into public.spotify_history as h (user_id, plays, first_at, last_at, imported_at)
  values (uid, added, lo, hi, now())
  on conflict (user_id) do update set
    plays = h.plays + excluded.plays,
    first_at = least(h.first_at, excluded.first_at),
    last_at = greatest(h.last_at, excluded.last_at),
    imported_at = now();
  return jsonb_build_object('added', added);
end
$$;

-- Take the history download out again (two-step), e.g. to add it afresh. Live plays stay.
create or replace function public.spotify_forget_history()
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  uid uuid := public.spotify_owner();
  n int;
begin
  if uid is null then raise exception 'owner only' using errcode = '42501'; end if;
  if coalesce((select auth.jwt() ->> 'aal'), '') <> 'aal2' then raise exception 'two_step' using errcode = '42501'; end if;
  delete from public.spotify_plays where user_id = uid and source = 'i';
  get diagnostics n = row_count;
  delete from public.spotify_history where user_id = uid;
  return jsonb_build_object('removed', n);
end
$$;

revoke all on function public.spotify_home(), public.spotify_days(date, date), public.spotify_alltime(),
  public.spotify_import(jsonb, jsonb), public.spotify_forget_history() from public, anon;
grant execute on function public.spotify_home(), public.spotify_days(date, date), public.spotify_alltime(),
  public.spotify_import(jsonb, jsonb), public.spotify_forget_history() to authenticated;

-- Every 30 minutes while Spotify is signed in: save the latest plays.
select cron.schedule('spotify-poll', '11,41 * * * *', $cron$
  select net.http_post(
    url := 'https://yfbarahnwcrwewtpithb.supabase.co/functions/v1/spotify',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-key', (select value from public.spotify_config where key = 'cron_key')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 60000
  )
  where exists (select 1 from public.spotify_links where refresh_token is not null and status = 'ok')
    and exists (select 1 from public.spotify_config where key = 'cron_key');
$cron$);

notify pgrst, 'reload schema';
