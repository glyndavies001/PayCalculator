-- Vaulted v1.26.0: gas from the smart meter, through Bright, by UK day (like energy_house).
-- Applied with the Supabase tool.
alter table public.energy_links add column if not exists bright_gas_resource text;

create table if not exists public.energy_gas (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  kwh numeric not null,
  halves integer not null,
  fetched_at timestamptz not null default now(),
  primary key (user_id, day)
);
alter table public.energy_gas enable row level security;
create policy "household reads gas days" on public.energy_gas for select to authenticated
  using (exists (select 1 from public.profiles p where p.id = (select auth.uid())));

-- A day only changes when the new read covers at least as many half-hours.
create or replace function public.energy_gas_put(p_user uuid, p_days jsonb) returns integer
language sql set search_path = public as $$
  with x as (
    select (e ->> 'day')::date as day, (e ->> 'kwh')::numeric as kwh, (e ->> 'halves')::int as halves
    from jsonb_array_elements(p_days) e
  ), up as (
    insert into public.energy_gas (user_id, day, kwh, halves, fetched_at)
    select p_user, day, kwh, halves, now() from x where halves > 0
    on conflict (user_id, day) do update set kwh = excluded.kwh, halves = excluded.halves, fetched_at = now()
      where excluded.halves >= public.energy_gas.halves
    returning 1
  )
  select count(*)::int from up
$$;
