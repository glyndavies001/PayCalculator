-- v1.48.0: Post's "Not needed". Glyn marks an email that didn't need him; his phone puts the last 20 in
-- Claude's flag prompt as examples, so emails like them aren't flagged again. Glyn's own column, like the flags.
alter table public.mail_items add column if not exists not_needed boolean not null default false;
grant update (not_needed) on public.mail_items to authenticated;
notify pgrst, 'reload schema';
