-- Race tests for migration 038, part 1: fixtures. These need real concurrent
-- sessions, so unlike cohorts_test.sql they commit; cleanup.sql removes
-- everything again. Run through `scripts/db.sh local:races` or
-- `scripts/db.sh staging:races`, never by hand on production.
--
-- Other open rooms are locked for the length of the test (and restored by
-- cleanup.sql) so auto-assign can only choose the race room.
do $$ begin
  if to_regclass('race_test.saved_status') is not null then
    raise exception 'race_test already exists: run cleanup.sql first';
  end if;
end $$;
create schema race_test;
create table race_test.saved_status as select id, status from public.cohorts where status = 'open';
update public.cohorts set status = 'locked' where id in (select id from race_test.saved_status);

create function race_test.u(i integer) returns uuid language sql immutable as $$
  select ('cd000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid
$$;
insert into auth.users (id, email, raw_user_meta_data)
select race_test.u(i), 'race' || i || '@cohort.test', json_build_object('full_name', 'Race Tester ' || i)::jsonb
from generate_series(1, 14) i;
-- 1..13 approved; 14 stays pending for the double-approval race.
update public.profiles set status = 'approved' where id in (select race_test.u(i) from generate_series(1, 13) i);

create table race_test.room as
  select (public.create_cohort_room('Race test room', 'open')->>'cohort_id')::uuid as id;
select public.assign_user_to_cohort(race_test.u(i), (select id from race_test.room), 'admin')
from generate_series(1, 11) i;
select 'race room seats before: ' || count(*) from public.cohort_members where cohort_id = (select id from race_test.room);
