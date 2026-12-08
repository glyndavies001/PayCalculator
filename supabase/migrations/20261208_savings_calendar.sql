-- Vaulted v1.41.0: Hollie sees the calendar (read-only), and the Savings tab's House pot.

-- Home's tile and the Calendar page's first look. Glyn (owner): as before. Hollie (any other household
-- profile): only what Glyn shows: the calendars he's ticked (and Vaulted's), their names and colours, and
-- their events from the last read. No email or problems: those are his setup.
create or replace function public.cal_home()
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  l public.cal_links%rowtype;
  r text;
  shown jsonb;
begin
  select p.role into r from public.profiles p where p.id = (select auth.uid());
  if r is null then
    return null;
  end if;
  select * into l from public.cal_links where id = 1;
  if r = 'owner' then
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
  end if;
  if l.refresh_token is null then
    return jsonb_build_object('viewer', true, 'linked', false, 'status', null, 'calendars', '[]'::jsonb, 'events', '[]'::jsonb, 'events_at', null);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', c->>'id', 'name', c->>'name', 'color', c->>'color', 'on', true,
                                               'vaulted', coalesce((c->>'vaulted')::boolean, false))), '[]'::jsonb)
    into shown
    from jsonb_array_elements(coalesce(l.calendars, '[]'::jsonb)) c
   where coalesce((c->>'on')::boolean, false) or coalesce((c->>'vaulted')::boolean, false) or c->>'id' = l.vaulted_cal;
  return jsonb_build_object(
    'viewer', true,
    'linked', true,
    'status', l.status,
    'calendars', shown,
    'events', (select coalesce(jsonb_agg(e), '[]'::jsonb) from jsonb_array_elements(coalesce(l.events, '[]'::jsonb)) e
                where e->>'cal' in (select s->>'id' from jsonb_array_elements(shown) s)),
    'events_at', l.events_at
  );
end;
$$;
revoke all on function public.cal_home() from public, anon;
grant execute on function public.cal_home() to authenticated;

-- The Savings tab (both phones): the joint account's pot called House, from Glyn's Monzo link (his
-- bank_pots and bank_pot_history rows, which only his login can read), with every balance it has had.
-- hist: [[first seen, balance in pence], ...] oldest first. null for anyone outside the household.
create or replace function public.house_savings()
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  owner_id uuid;
  p record;
begin
  if not exists (select 1 from public.profiles where id = (select auth.uid())) then
    return null;
  end if;
  select id into owner_id from public.profiles where role = 'owner' limit 1;
  select bp.pot_id, bp.name, bp.balance, bp.goal_amount, bp.updated_at
    into p
    from public.bank_pots bp
    join public.bank_accounts ba on ba.account_id = bp.account_id and ba.user_id = bp.user_id
   where bp.user_id = owner_id and ba.type = 'uk_retail_joint' and not coalesce(bp.deleted, false)
     and lower(btrim(bp.name)) = 'house'
   order by bp.updated_at desc nulls last
   limit 1;
  if p.pot_id is null then
    return jsonb_build_object('found', false);
  end if;
  return jsonb_build_object(
    'found', true,
    'name', p.name,
    'balance', p.balance,
    'monzo_goal', p.goal_amount,
    'at', p.updated_at,
    'hist', (select coalesce(jsonb_agg(jsonb_build_array(h.first_seen, h.balance) order by h.first_seen, h.id), '[]'::jsonb)
               from public.bank_pot_history h where h.user_id = owner_id and h.pot_id = p.pot_id)
  );
end;
$$;
revoke all on function public.house_savings() from public, anon;
grant execute on function public.house_savings() to authenticated;

notify pgrst, 'reload schema';
