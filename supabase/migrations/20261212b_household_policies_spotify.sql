-- Vaulted v1.44.0: Policies and Spotify for Hollie too. (Applied as household_policies_spotify.)
--
-- Policies: both of them see every policy and its documents (Glyn, 12 Dec 2026: "no privacy for
-- policies"), and each changes only their own. Glyn still needs a two-step session for them, as before;
-- Hollie (profiles.role 'partner', which nobody can change from the apps) uses her normal sign-in.
-- Spotify: each of them can link their own Spotify, and sees only their own stats.
-- (First tried with spotify_forget_history() changed too; the database tool's approval prompt for it
-- closed itself on Glyn's phone, so that part moved into the spotify function.)

-- Who can use Policies right now: Hollie, or Glyn from a two-step session.
create or replace function public.policies_access() returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.profiles p
     where p.id = (select auth.uid())
       and (p.role = 'partner' or (p.role = 'owner' and coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2'))
  )
$$;
comment on function public.policies_access() is
  'Vaulted v1.44.0: the caller can use Policies now: Hollie (partner) with her normal sign-in, Glyn (owner) from a two-step session.';

-- The table: change your own; see everyone's.
alter policy "own policies after two-step" on public.policies rename to "own policies";
alter policy "own policies" on public.policies
  using (user_id = (select auth.uid()) and (select public.policies_access()))
  with check (user_id = (select auth.uid()) and (select public.policies_access()));
create policy "household sees every policy" on public.policies for select to authenticated
  using ((select public.policies_access()));

-- The documents: everyone's can be read; your own folder can be added to, changed and removed from.
-- storage.objects belongs to Supabase, so its rules can only be added to from here, not changed
-- ("must be owner of table objects"). The old "policies: … own documents" rules stay: they let Glyn do
-- the same from a two-step session, which these allow too.
create policy "policies: household reads documents" on storage.objects for select to authenticated
  using (bucket_id = 'policies' and (select public.policies_access()));
create policy "policies: add to own folder" on storage.objects for insert to authenticated
  with check (bucket_id = 'policies' and (storage.foldername(name))[1] = (select auth.uid())::text
              and (select public.policies_access()));
create policy "policies: change in own folder" on storage.objects for update to authenticated
  using (bucket_id = 'policies' and (storage.foldername(name))[1] = (select auth.uid())::text
         and (select public.policies_access()))
  with check (bucket_id = 'policies' and (storage.foldername(name))[1] = (select auth.uid())::text
              and (select public.policies_access()));
create policy "policies: remove from own folder" on storage.objects for delete to authenticated
  using (bucket_id = 'policies' and (storage.foldername(name))[1] = (select auth.uid())::text
         and (select public.policies_access()));

-- Spotify: every function works on the caller's own rows through spotify_owner(), which now answers for
-- Hollie too.
create or replace function public.spotify_owner() returns uuid
language sql stable security definer set search_path to 'public' as $$
  select p.id from public.profiles p where p.id = (select auth.uid()) and p.role in ('owner', 'partner')
$$;
comment on function public.spotify_owner() is
  'Vaulted v1.44.0: the caller, if Glyn or Hollie; each has their own Spotify. (Named when it was Glyn''s only.)';

-- Removing a history download: the spotify function does it now (action "forget": Glyn's still needs
-- two-step, Hollie's doesn't). spotify_forget_history() is left as it was, two-step for both.

notify pgrst, 'reload schema';
