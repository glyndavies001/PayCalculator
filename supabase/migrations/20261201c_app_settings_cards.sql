-- Vaulted v1.35.0: Hollie's Cards page (Finance) — her credit cards and their limits, typed by her:
-- [{id, name, limit}]. In her own app_settings row, so only her login can read it (existing RLS).
alter table public.app_settings add column if not exists cards jsonb;
