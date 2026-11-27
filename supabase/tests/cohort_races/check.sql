-- Race tests, part 3: what happened. Prints one line per check.
select case when count(*) = 12 then 'PASS' else 'FAIL' end
       || ' last seat: race room holds exactly 12 (has ' || count(*) || ')'
from public.cohort_members where cohort_id = (select id from race_test.room);
select case when count(*) = 1 then 'PASS' else 'FAIL' end
       || ' last seat: exactly one racer got it (' || count(*) || ')'
from public.cohort_members where cohort_id = (select id from race_test.room) and user_id in (race_test.u(12), race_test.u(13));
select case when count(*) = 1 and bool_and(c.room_number > (select room_number from public.cohorts where id = (select id from race_test.room))) then 'PASS' else 'FAIL' end
       || ' last seat: the other racer opened a new room (' || coalesce(string_agg(c.name, ', '), 'none') || ')'
from public.cohort_members m join public.cohorts c on c.id = m.cohort_id
where m.user_id in (race_test.u(12), race_test.u(13)) and m.cohort_id <> (select id from race_test.room);
select case when max(n) = 1 and count(*) = 13 then 'PASS' else 'FAIL' end
       || ' nobody is in two rooms (13 seated, max rooms per person ' || coalesce(max(n), 0) || ')'
from (select user_id, count(*) n from public.cohort_members
      where user_id in (select race_test.u(i) from generate_series(1, 13) i) group by user_id) x;
