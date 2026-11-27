-- Race tests, part 4: remove everything setup.sql and the races made, and
-- restore the rooms it locked.
do $$ begin
  if to_regclass('race_test.saved_status') is null then
    raise notice 'nothing to clean up';
    return;
  end if;
  -- Only rooms the test made: the race room, and rooms holding nobody but
  -- race testers. A real room is never deleted, even if a tester ended up in it.
  delete from public.cohorts c
  where c.id in (select id from race_test.room)
     or (exists (select 1 from public.cohort_members m
                 where m.cohort_id = c.id and m.user_id in (select race_test.u(i) from generate_series(1, 14) i))
         and not exists (select 1 from public.cohort_members m
                         where m.cohort_id = c.id and m.user_id not in (select race_test.u(i) from generate_series(1, 14) i)));
  delete from auth.users where id in (select race_test.u(i) from generate_series(1, 14) i);
  update public.cohorts c set status = s.status from race_test.saved_status s where s.id = c.id;
end $$;
drop schema if exists race_test cascade;
