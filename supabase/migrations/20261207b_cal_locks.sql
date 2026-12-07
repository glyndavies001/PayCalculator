-- Vaulted v1.40.1: one calendar push, and one making of the "Vaulted" calendar, at a time.
-- Two tabs or phones pushing at once put every payday and renewal in twice, and each could make
-- its own Vaulted calendar. The calendar function takes these as locks (a time, cleared when done;
-- one older than 2 minutes counts as free, so a crash can't leave it stuck).
alter table public.cal_links add column if not exists push_lock timestamptz;
alter table public.cal_links add column if not exists make_lock timestamptz;
