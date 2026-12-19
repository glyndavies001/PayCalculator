-- Vaulted v1.49.0 tidy, for Glyn to paste in Supabase → SQL editor (the Supabase tool's approval prompt closes
-- itself on his phone). Run it once both phones have opened v1.49.0. Safe to run more than once.

-- The old Car exception (v1.13.56 made Car a plain fixed £100 split; nothing reads this any more).
alter table public.shared_bills drop column if exists is_car_glyn;
alter table public.scheduled_bills drop column if exists is_car_glyn;

-- The timesheet secret (v1.49.0: timesheets no longer need it) and the old Google script's key (v1.45.0).
delete from public.inbox_config where key in ('timesheet_token', 'inbox_key');

notify pgrst, 'reload schema';
