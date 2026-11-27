-- Rooms reset, PART 1 of 2: READ-ONLY CHECK. Changes nothing.
-- Goes with migration 038 (rooms of 12).
--
-- Paste into Supabase → SQL Editor (PRODUCTION project) and click Run.
-- Shows every room PART 2 would delete, with its seats, invites, join
-- requests and room posts. Expect exactly 3 rooms. If the numbers aren't what
-- you expect, stop.

select
  c.name,
  c.created_at,
  (select count(*) from public.cohort_members m where m.cohort_id = c.id)       as seats,
  (select count(*) from public.cohort_invites i where i.cohort_id = c.id)       as invites,
  (select count(*) from public.cohort_join_requests r where r.cohort_id = c.id) as join_requests,
  (select count(*) from public.posts p where p.cohort_id = c.id)                as room_posts
from public.cohorts c
order by c.created_at;
