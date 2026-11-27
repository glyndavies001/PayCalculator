-- v1.29.0: Vaulted's chat spends the Claude credit at a steady pace, so it lasts until it expires.
--
-- ai_chat_allowance(): this week's chat allowance (Monday to Sunday, UK time) and what the chat has
-- spent of it. The credit left at the start of the week (or when the balance was last entered, if
-- that's later), less a reserve for payslip, timesheet and policy reads (their rate over the last 60
-- days, to the expiry date, x1.5, and at least $2), is spread evenly over the days to expiry; this
-- week's share is the chat's. What isn't used carries on into later weeks. Glyn's credit details are
-- his alone, so this runs as the function's owner, and only for the two of you (profiles.role).
create or replace function public.ai_chat_allowance()
returns json
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  me uuid := (select auth.uid());
  owner_id uuid;
  bal numeric;
  bal_at timestamptz;
  exp date;
  today date := (now() at time zone 'Europe/London')::date;
  wk_start timestamptz := date_trunc('week', now() at time zone 'Europe/London') at time zone 'Europe/London';
  wk_end timestamptz;
  start_at timestamptz;
  used_before numeric;
  used_all numeric;
  chat_spent numeric;
  other_60 numeric;
  avg_cost numeric;
  days_left numeric;
  window_days numeric;
  reserve numeric;
  pool numeric;
  allowance numeric;
  left_now numeric;
begin
  if me is null or not exists (select 1 from profiles where id = me and role in ('owner', 'partner')) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select id into owner_id from profiles where role = 'owner' limit 1;
  select balance_usd, balance_at, expires_on into bal, bal_at, exp from ai_credit where user_id = owner_id;
  if bal is null or exp is null then
    return json_build_object('pacing', false);
  end if;

  wk_end := wk_start + interval '7 days';
  start_at := greatest(wk_start, coalesce(bal_at, wk_start));
  select coalesce(sum(cost_usd), 0) into used_before from ai_usage where at > coalesce(bal_at, '-infinity'::timestamptz) and at < start_at;
  select coalesce(sum(cost_usd), 0) into used_all from ai_usage where at > coalesce(bal_at, '-infinity'::timestamptz);
  select coalesce(sum(cost_usd), 0) into chat_spent from ai_usage where source = 'chat' and at >= start_at;
  select coalesce(sum(cost_usd), 0) into other_60 from ai_usage where source <> 'chat' and at > now() - interval '60 days';
  select coalesce(avg(cost_usd), 0.02) into avg_cost from ai_usage where source = 'chat' and cost_usd > 0 and at > now() - interval '30 days';
  left_now := bal - used_all;

  if exp < today then
    return json_build_object('pacing', true, 'allowed', false, 'reason', 'expired', 'expires_on', exp, 'left_usd', round(left_now, 4));
  end if;

  -- Days from the start of this window to the end of the expiry day.
  days_left := greatest(1, extract(epoch from (((exp + 1)::timestamp at time zone 'Europe/London') - start_at)) / 86400);
  window_days := least(days_left, extract(epoch from (wk_end - start_at)) / 86400);
  reserve := greatest(2, other_60 / 60 * days_left * 1.5);
  pool := greatest(0, bal - used_before - reserve);
  allowance := pool * window_days / days_left;

  return json_build_object(
    'pacing', true,
    'allowed', chat_spent < allowance,
    'reason', case when pool <= 0 then 'low' when chat_spent >= allowance then 'week' else null end,
    'allowance_usd', round(allowance, 4),
    'spent_usd', round(chat_spent, 4),
    'left_usd', round(left_now, 4),
    'avg_cost_usd', round(avg_cost, 4),
    'questions_left', greatest(0, floor((allowance - chat_spent) / greatest(avg_cost, 0.005))),
    'resets_at', wk_end,
    'expires_on', exp
  );
end
$$;

revoke all on function public.ai_chat_allowance() from public, anon;
grant execute on function public.ai_chat_allowance() to authenticated;
