-- Rooms reset, PART 2 of 2: DELETES every room. Run PART 1 first.
-- Goes with migration 038 (rooms of 12).
--
-- What it does, in one transaction:
--   * refuses to run unless there are exactly 3 rooms (what PART 1 showed);
--     edit expected_rooms below if that number changed on purpose
--   * keeps the room posts: they're detached from their room (cohort_id set to
--     null) instead of being deleted with it. Detached room posts aren't
--     visible to members (the read rule needs a room), only to the service
--     role. Delete the "update public.posts" line if you'd rather they go.
--   * deletes every room; seats, invites and join requests go with them
--     (on delete cascade)
--   * clears any "left my room" flags, so everyone starts fresh
-- Afterwards there are no rooms, so the next approved member opens Room 1
-- (migration 038 numbers rooms from the highest existing number, which is now
-- none).
--
-- Paste into Supabase → SQL Editor (PRODUCTION project) and click Run.
-- The SQL editor runs it as one transaction: if anything fails, nothing changes.

do $$
declare
  expected_rooms constant integer := 3;
  n_rooms integer;
  n_seats integer;
  n_posts integer;
begin
  select count(*) into n_rooms from public.cohorts;
  if n_rooms <> expected_rooms then
    raise exception 'Stopped: found % rooms, expected %. Nothing was changed. Run PART 1 again.', n_rooms, expected_rooms;
  end if;
  select count(*) into n_seats from public.cohort_members;

  update public.posts set cohort_id = null where cohort_id is not null;
  get diagnostics n_posts = row_count;

  delete from public.cohorts;

  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'profiles' and column_name = 'cohort_opt_out') then
    execute 'update public.profiles set cohort_opt_out = false, cohort_opt_out_at = null, cohort_opt_out_reason = null where cohort_opt_out';
  end if;

  raise notice 'Deleted % rooms and % seats; kept % room posts (detached).', n_rooms, n_seats, n_posts;
end $$;

-- Should be 0 and 0.
select (select count(*) from public.cohorts) as rooms_left,
       (select count(*) from public.cohort_members) as seats_left;
