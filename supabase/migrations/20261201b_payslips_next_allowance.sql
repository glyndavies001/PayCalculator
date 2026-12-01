-- Next month's performance allowance, as the payslip's Messages give it (Vaulted v1.33.0):
-- "Your additional hourly allowance for December will be £0.80." The bonus no longer decides it.
-- Null when the payslip doesn't say (older payslips).
alter table public.payslips add column if not exists next_allowance numeric;
