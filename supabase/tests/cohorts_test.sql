-- ---------------------------------------------------------------------------
-- Room (cohort) database tests — migration 038.
--
-- HOW TO RUN
--   Locally:   scripts/db.sh local         (runs this file after the Hackathon tests)
--   Staging:   scripts/db.sh staging:test  (or paste this whole file into the
--              staging project's SQL editor and run it)
--   NEVER against production.
--
-- Like the Hackathon tests it ENDS BY RAISING AN ERROR ON PURPOSE, so every
-- change rolls back. Success reads:  ALL <n> TESTS PASSED (every change was rolled back)
--
-- Two things one transaction can't show are covered by
-- scripts/test-cohort-races.sh: two approvals racing for the last seat, and a
-- double approval running the trial setup once.
-- ---------------------------------------------------------------------------

begin;

create schema tests;
grant usage on schema tests to anon, authenticated, service_role;
create table tests.results (n serial primary key, name text not null, ok boolean not null, detail text);
grant select, insert on tests.results to anon, authenticated, service_role;
grant usage on sequence tests.results_n_seq to anon, authenticated, service_role;

-- c(1)…c(40) are test members; c(0) is the admin.
create function tests.c(i integer) returns uuid language sql immutable as $$
  select ('cc000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid
$$;

create function tests.become(p_role text, p_uid uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'none', true);
  if p_role = 'db' then
    perform set_config('request.jwt.claims', '', true);
    return;
  end if;
  perform set_config('role', p_role, true);
  perform set_config('request.jwt.claims',
    case when p_uid is null then json_build_object('role', p_role)
         else json_build_object('sub', p_uid, 'role', p_role) end::text, true);
end $$;
create function tests.login(i integer) returns void language sql as $$ select tests.become('authenticated', tests.c(i)) $$;
create function tests.service() returns void language sql as $$ select tests.become('service_role', null) $$;
create function tests.as_db() returns void language sql as $$ select tests.become('db', null) $$;

create function tests.ok(p_name text, p_cond boolean, p_detail text default null) returns void
language plpgsql as $$
begin
  insert into tests.results (name, ok, detail)
  values (p_name, coalesce(p_cond, false),
          case when coalesce(p_cond, false) then null
               else coalesce(p_detail, 'condition was ' || coalesce(p_cond::text, 'null')) end);
end $$;
create function tests.eq(p_name text, p_got text, p_want text) returns void language plpgsql as $$
begin
  perform tests.ok(p_name, p_got is not distinct from p_want,
    'got ' || coalesce(p_got, 'NULL') || ', wanted ' || coalesce(p_want, 'NULL'));
end $$;
create function tests.throws(p_name text, p_sql text, p_expect text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    perform tests.ok(p_name, sqlerrm ilike '%' || p_expect || '%',
      'raised "' || sqlerrm || '", wanted one mentioning "' || p_expect || '"');
    return;
  end;
  perform tests.ok(p_name, false, 'no error was raised');
end $$;
create function tests.affected(p_sql text) returns bigint language plpgsql as $$
declare n bigint;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;

-- Fixture helpers, run as the database owner whoever is acting.
create function tests.room_of(i integer) returns uuid language sql security definer set search_path = public as $$
  select cohort_id from public.cohort_members where user_id = tests.c(i)
$$;
create function tests.room_name_of(i integer) returns text language sql security definer set search_path = public as $$
  select c.name from public.cohort_members m join public.cohorts c on c.id = m.cohort_id where m.user_id = tests.c(i)
$$;
create function tests.size(p_room uuid) returns integer language sql security definer set search_path = public as $$
  select count(*)::integer from public.cohort_members where cohort_id = p_room
$$;
create function tests.assign(i integer, p_room uuid default null, p_via text default 'auto', p_token text default null)
returns jsonb language sql as $$
  select public.assign_user_to_cohort(tests.c(i), p_room, p_via, p_token)
$$;
create function tests.finish() returns void language plpgsql as $$
declare total integer; failed integer; list text;
begin
  perform tests.as_db();
  select count(*), count(*) filter (where not ok),
         string_agg(format('#%s %s (%s)', n, name, detail), E';\n' order by n) filter (where not ok)
  into total, failed, list from tests.results;
  if failed = 0 then
    raise exception 'ALL % TESTS PASSED (every change was rolled back)', total;
  end if;
  raise exception E'% OF % TESTS FAILED (every change was rolled back):\n%', failed, total, list;
end $$;
grant execute on all functions in schema tests to anon, authenticated, service_role;

-- ============================================================================
-- Fixtures: a clean slate (inside this transaction only), 40 approved members,
-- one admin, and a pending, a suspended and a lapsed member.
-- ============================================================================
delete from public.cohorts;
delete from public.platform_settings where key = 'cohort_capacity';

insert into auth.users (id, email, raw_user_meta_data)
select tests.c(i), 'room' || i || '@cohort.test', json_build_object('full_name', 'Room Tester ' || i)::jsonb
from generate_series(0, 44) i;
update public.profiles set status = 'approved' where id in (select tests.c(i) from generate_series(0, 40) i);
update public.profiles set is_admin = true where id = tests.c(0);
-- c(41) stays pending; c(42) is suspended; c(43) is approved but lapsed.
update public.profiles set status = 'suspended' where id = tests.c(42);
update public.profiles set status = 'approved' where id = tests.c(43);
insert into public.subscriptions (user_id, tier, status, seat_released_at)
values (tests.c(43), 'free', 'canceled', now());

select tests.service();

-- ============================================================================
-- 1. The first member ever opens Room 1
-- ============================================================================
select tests.eq('first member: seated', (tests.assign(1)->>'ok'), 'true');
select tests.eq('first member: ...in a room created for them', (tests.assign(1)->>'already'), 'true');
select tests.eq('first member: ...named Room 1', tests.room_name_of(1), 'Room 1');
select tests.eq('first member: ...numbered 1',
  (select room_number::text from public.cohorts where id = tests.room_of(1)), '1');

-- ============================================================================
-- 2. Eleven, then the twelfth, then the thirteenth opens Room 2
-- ============================================================================
select tests.assign(i) from generate_series(2, 11) i;
select tests.eq('cap: 11 seated in Room 1', tests.size(tests.room_of(1))::text, '11');
select tests.assign(12);
select tests.eq('cap: the 12th joins Room 1', tests.room_name_of(12), 'Room 1');
select tests.eq('cap: Room 1 holds 12', tests.size(tests.room_of(1))::text, '12');
select tests.eq('cap: the 13th opens a new room', (tests.assign(13)->>'created'), 'true');
select tests.eq('cap: ...Room 2', tests.room_name_of(13), 'Room 2');
select tests.eq('cap: assigning again changes nothing', (tests.assign(13)->>'already'), 'true');

-- The trigger holds the line for every path, the service role included.
select tests.throws('cap: a 13th seat inserted directly is refused',
  $$ insert into cohort_members (user_id, cohort_id) values (tests.c(14), tests.room_of(1)) $$, 'cohort_full');
select tests.throws('cap: moving someone into a full room directly is refused',
  $$ update cohort_members set cohort_id = tests.room_of(1) where user_id = tests.c(13) $$, 'cohort_full');
select tests.eq('cap: an admin add into a full room is refused',
  (tests.assign(14, tests.room_of(1), 'admin')->>'reason'), 'room_full');

-- The cap is read from one setting.
insert into public.platform_settings (key, value) values ('cohort_capacity', '2');
select tests.eq('capacity setting: Room 2 fills at 2', (tests.assign(14)->>'cohort_id'), tests.room_of(13)::text);
select tests.eq('capacity setting: ...and the next opens a room', (tests.assign(15)->>'created'), 'true');
select tests.eq('capacity setting: ...Room 3', tests.room_name_of(15), 'Room 3');
delete from public.platform_settings where key = 'cohort_capacity';
select tests.throws('one room each: a second seat is refused even with space',
  $$ insert into cohort_members (user_id, cohort_id) values (tests.c(15), tests.room_of(13)) $$, 'one_room_per_user');

-- ============================================================================
-- Fail closed: a setting that can't be read seats nobody
-- ============================================================================
insert into public.platform_settings (key, value) values ('cohort_capacity', 'twelve');
select tests.throws('fail closed: an unreadable cap raises', $$ select tests.assign(16) $$, 'invalid input syntax');
select tests.ok('fail closed: ...and the member stays unassigned', tests.room_of(16) is null);
select tests.throws('fail closed: the trigger refuses too',
  $$ insert into cohort_members (user_id, cohort_id) values (tests.c(16), tests.room_of(13)) $$, 'invalid input syntax');
delete from public.platform_settings where key = 'cohort_capacity';

-- ============================================================================
-- 3. Pending, suspended, lapsed and admins never take a seat
-- ============================================================================
select tests.eq('pending: auto-assign refuses', (tests.assign(41)->>'reason'), 'not_approved');
select tests.eq('pending: a join link refuses',
  (tests.assign(41, tests.room_of(13), 'join_link')->>'reason'), 'not_approved');
select tests.eq('pending: even an admin add refuses',
  (tests.assign(41, tests.room_of(13), 'admin')->>'reason'), 'not_approved');
select tests.throws('pending: a direct insert as the service role is refused',
  $$ insert into cohort_members (user_id, cohort_id) values (tests.c(41), tests.room_of(13)) $$, 'only approved');
select tests.eq('suspended: refused', (tests.assign(42)->>'reason'), 'not_approved');
select tests.eq('lapsed (seat released): refused', (tests.assign(43)->>'reason'), 'not_eligible');
select tests.eq('admin: auto-assign never seats an admin', (tests.assign(0)->>'reason'), 'admin');
select tests.throws('admin: a direct insert is refused',
  $$ insert into cohort_members (user_id, cohort_id) values (tests.c(0), tests.room_of(13)) $$, 'admins');

-- A pending member, signed in, trying the database directly.
select tests.login(41);
-- (The seat trigger refuses before RLS is even asked.)
select tests.throws('pending (signed in): can''t insert their own seat',
  $$ insert into cohort_members (user_id, cohort_id) values (tests.c(41), tests.c(41)) $$, 'only approved');
select tests.throws('pending (signed in): can''t call the assignment function',
  $$ select public.assign_user_to_cohort(tests.c(41)) $$, 'permission denied');
select tests.eq('pending (signed in): sees no rooms', (select count(*) from cohorts)::text, '0');
select tests.eq('pending (signed in): reads no room posts',
  (select count(*) from posts where post_type = 'cohort')::text, '0');
select tests.service();

-- Approved members can't seat themselves either.
select tests.login(16);
select tests.throws('member: can''t insert their own seat',
  $$ insert into cohort_members (user_id, cohort_id) values (tests.c(16), (select id from cohorts where room_number = 2)) $$, 'row-level security');
select tests.throws('member: can''t call the assignment function',
  $$ select public.assign_user_to_cohort(tests.c(16)) $$, 'permission denied');
select tests.throws('member: can''t create a room',
  $$ insert into cohorts (name) values ('my room') $$, 'row-level security');
select tests.service();

-- Suspending a seated member, or making them an admin, empties the seat.
update public.profiles set status = 'suspended' where id = tests.c(2);
select tests.ok('suspend: the seat goes at once', tests.room_of(2) is null);
update public.profiles set is_admin = true where id = tests.c(3);
select tests.ok('made admin: the seat goes at once', tests.room_of(3) is null);
select tests.eq('...Room 1 now has 10', tests.size(tests.room_of(1))::text, '10');
update public.profiles set is_admin = false, status = 'approved' where id in (tests.c(2), tests.c(3));

-- ============================================================================
-- 4. Invite-only and locked rooms are skipped by auto-assign
-- ============================================================================
-- Room 1 has two free seats now. Make it invite-only: the next member must not land there.
update public.cohorts set status = 'invite_only' where room_number = 1;
select tests.assign(17);
select tests.ok('invite-only: auto-assign skips it', tests.room_name_of(17) is distinct from 'Room 1');
update public.cohorts set status = 'locked' where room_number = 1;
select tests.assign(18);
select tests.ok('locked: auto-assign skips it', tests.room_name_of(18) is distinct from 'Room 1');
select tests.eq('is_open follows status', (select is_open::text from cohorts where room_number = 1), 'false');
select tests.throws('is_open can''t be written', $$ update cohorts set is_open = true where room_number = 1 $$, 'only be updated to DEFAULT');
select tests.eq('locked: a join link refuses',
  (tests.assign(19, (select id from cohorts where room_number = 1), 'join_link')->>'reason'), 'locked');
update public.cohorts set status = 'invite_only' where room_number = 1;
select tests.eq('invite-only: a join link refuses',
  (tests.assign(19, (select id from cohorts where room_number = 1), 'join_link')->>'reason'), 'invite_only');

-- Invites: valid, used, expired, wrong room.
insert into public.cohort_invites (cohort_id, inviter_id, token, expires_at)
values ((select id from cohorts where room_number = 1), tests.c(1), 'tok-valid', now() + interval '1 day'),
       ((select id from cohorts where room_number = 1), tests.c(1), 'tok-expired', now() - interval '1 day');
select tests.eq('invite: an expired invite refuses',
  (tests.assign(19, (select id from cohorts where room_number = 1), 'invite', 'tok-expired')->>'reason'), 'invite_expired');
select tests.eq('invite: a token for another room refuses',
  (tests.assign(19, tests.room_of(13), 'invite', 'tok-valid')->>'reason'), 'invalid_invite');
select tests.eq('invite: an unseated member with a valid invite gets in',
  (tests.assign(19, (select id from cohorts where room_number = 1), 'invite', 'tok-valid')->>'ok'), 'true');
select tests.eq('invite: ...and it is marked used',
  (select used_by::text from cohort_invites where token = 'tok-valid'), tests.c(19)::text);
select tests.eq('invite: someone else can''t reuse it',
  (tests.assign(20, (select id from cohorts where room_number = 1), 'invite', 'tok-valid')->>'reason'), 'invite_used');

select tests.login(1);
select tests.eq('invite (signed in): a member can''t edit an invite',
  tests.affected($$ update cohort_invites set used_by = null, used_at = null where token = 'tok-valid' $$)::text, '0');
select tests.throws('invite (signed in): can''t create one already marked used',
  $$ insert into cohort_invites (cohort_id, inviter_id, used_by) values (tests.room_of(1), tests.c(1), tests.c(30)) $$, 'row-level security');
select tests.service();

-- ============================================================================
-- 5. Admins read every room without a seat (server-side check in the app;
--    here: they hold no seat and the data is reachable with the service role)
-- ============================================================================
select tests.eq('admin: holds no seat anywhere',
  (select count(*) from cohort_members where user_id = tests.c(0))::text, '0');
insert into public.posts (author_id, content, post_type, cohort_id)
values (tests.c(13), 'room 2 post', 'cohort', tests.room_of(13));
select tests.login(0);
select tests.eq('admin: reads a room''s posts without a seat',
  (select count(*) from posts where content = 'room 2 post')::text, '1');
select tests.ok('admin: reads every roster',
  (select count(distinct cohort_id) from cohort_members) >= 3);
select tests.throws('admin: can''t post in a room they''re not in',
  $$ insert into posts (author_id, content, post_type, cohort_id) values (tests.c(0), 'x', 'cohort', tests.room_of(13)) $$, 'row-level security');
select tests.login(16);
select tests.eq('unseated member: can''t read that room''s posts',
  (select count(*) from posts where content = 'room 2 post')::text, '0');
select tests.service();

-- ============================================================================
-- 6. Leaving sticks; admin remove and move
-- ============================================================================
select tests.eq('leave: removed', (public.remove_user_from_cohort(tests.c(4), 'left')->>'ok'), 'true');
select tests.ok('leave: ...no seat', tests.room_of(4) is null);
select tests.eq('leave: the safety net leaves them out', (tests.assign(4)->>'reason'), 'opted_out');
select tests.eq('leave: so does a join link', (tests.assign(4, tests.room_of(13), 'join_link')->>'reason'), 'opted_out');
select tests.ok('leave: still out after "reloading"', tests.room_of(4) is null);
select tests.login(4);
select tests.eq('leave (signed in): can''t clear their own opt-out',
  (select tests.affected($$ update profiles set cohort_opt_out = false where id = tests.c(4) $$)::text
     || '/' || (select cohort_opt_out::text from profiles where id = tests.c(4))), '1/true');
select tests.eq('leave (signed in): can''t delete a seat directly',
  tests.affected($$ delete from cohort_members where user_id = tests.c(5) $$)::text, '0');
select tests.service();
select tests.ok('leave (signed in): ...their roommate''s seat is untouched', tests.room_of(5) is not null);

-- Admin remove: unassigned, not straight back into the same room.
select tests.eq('admin remove: ok', (public.remove_user_from_cohort(tests.c(5), 'removed')->>'ok'), 'true');
select tests.eq('admin remove: the reason is recorded',
  (select cohort_opt_out_reason from profiles where id = tests.c(5)), 'removed');
select tests.eq('admin remove: the safety net doesn''t seat them again', (tests.assign(5)->>'reason'), 'opted_out');
select tests.ok('admin remove: ...unassigned', tests.room_of(5) is null);

-- Admin move: respects the cap, clears the opt-out.
select tests.eq('admin re-seat: an admin can seat them', (tests.assign(5, tests.room_of(13), 'admin')->>'ok'), 'true');
select tests.eq('admin re-seat: ...opt-out cleared', (select cohort_opt_out::text from profiles where id = tests.c(5)), 'false');
select tests.eq('admin move: moved from one room to another',
  (tests.assign(5, (select id from cohorts where room_number = 1), 'admin')->>'moved_from'), tests.room_of(13)::text);
select tests.eq('admin move: ...now in Room 1', tests.room_name_of(5), 'Room 1');
select tests.eq('admin move: ...in one room only', (select count(*) from cohort_members where user_id = tests.c(5))::text, '1');
select tests.assign(i, (select id from cohorts where room_number = 1), 'admin') from generate_series(20, 21) i;
select tests.eq('admin move: Room 1 is full at 12', tests.size((select id from cohorts where room_number = 1))::text, '12');
select tests.eq('admin move: a move into a full room is refused',
  (tests.assign(15, (select id from cohorts where room_number = 1), 'admin')->>'reason'), 'room_full');
select tests.eq('admin move: ...and they keep their old seat', tests.room_name_of(15), 'Room 3');

-- ============================================================================
-- 7. Join requests
-- ============================================================================
-- c(22) is unseated (cap tests stopped at 21); room 2 has space, Room 1 is full.
select tests.login(22);
select tests.throws('join request: can''t be filed as already approved',
  $$ insert into cohort_join_requests (cohort_id, user_id, status) values (tests.room_of(13), tests.c(22), 'approved') $$, 'row-level security');
insert into public.cohort_join_requests (cohort_id, user_id) values (tests.room_of(13), tests.c(22));
insert into public.cohort_join_requests (cohort_id, user_id) values ((select id from cohorts where room_number = 1), tests.c(22));
select tests.eq('join request: ...filed as pending, and they see their own',
  (select count(*) from cohort_join_requests where user_id = tests.c(22) and status = 'pending')::text, '2');
select tests.eq('join request: they can''t approve it themselves',
  tests.affected($$ update cohort_join_requests set status = 'approved' where user_id = tests.c(22) $$)::text, '0');
select tests.login(41);
select tests.throws('join request: a pending member can''t file one',
  $$ insert into cohort_join_requests (cohort_id, user_id) values (tests.room_of(13), tests.c(41)) $$, 'row-level security');
select tests.service();

select tests.eq('join request: approving into a full room is refused',
  (public.decide_cohort_join_request(
     (select id from cohort_join_requests where user_id = tests.c(22) and cohort_id = (select id from cohorts where room_number = 1)), true)->>'reason'),
  'room_full');
select tests.eq('join request: ...and stays pending',
  (select status from cohort_join_requests where user_id = tests.c(22) and cohort_id = (select id from cohorts where room_number = 1)), 'pending');
select tests.eq('join request: approving into a room with space seats them',
  (public.decide_cohort_join_request(
     (select id from cohort_join_requests where user_id = tests.c(22) and cohort_id = tests.room_of(13)), true)->>'status'),
  'approved');
select tests.eq('join request: ...in that room', tests.room_of(22)::text, tests.room_of(13)::text);
select tests.eq('join request: ...their other pending request is closed',
  (select status from cohort_join_requests where user_id = tests.c(22) and cohort_id = (select id from cohorts where room_number = 1)), 'declined');
select tests.eq('join request: ...and they''re told',
  (select count(*) from notifications where user_id = tests.c(22) and kind = 'cohort_request_approved')::text, '1');
select tests.eq('join request: deciding twice is refused',
  (public.decide_cohort_join_request(
     (select id from cohort_join_requests where user_id = tests.c(22) and cohort_id = tests.room_of(13)), true)->>'reason'),
  'already_approved');

-- ============================================================================
-- 8. Rooms: admin-created, numbered, renamed; no seat for the creator
-- ============================================================================
select tests.eq('create room: numbered next', (public.create_cohort_room(null, 'invite_only', null, tests.c(0))->>'name'), 'Room 4');
select tests.eq('create room: the creator isn''t seated',
  (select count(*) from cohort_members where user_id = tests.c(0))::text, '0');
select tests.eq('create room: it''s empty',
  tests.size((select id from cohorts where room_number = 4))::text, '0');
update public.cohorts set name = 'Night owls' where room_number = 4;
select tests.eq('rename: keeps its number', (select room_number::text from cohorts where name = 'Night owls'), '4');
select tests.eq('create room: numbering carries on after a rename',
  (public.create_cohort_room()->>'name'), 'Room 5');
select tests.throws('create room: an unknown status is refused',
  $$ select public.create_cohort_room('x', 'closed') $$, 'cohorts_status_check');

-- ============================================================================
-- 9. Members read their own room only
-- ============================================================================
insert into public.posts (author_id, content, post_type, cohort_id)
values (tests.c(1), 'room 1 only', 'cohort', (select id from cohorts where room_number = 1));
select tests.login(13);
select tests.eq('room content: a Room 2 member can''t read Room 1 posts',
  (select count(*) from posts where content = 'room 1 only')::text, '0');
select tests.login(1);
select tests.eq('room content: a Room 1 member can',
  (select count(*) from posts where content = 'room 1 only')::text, '1');
select tests.service();
update public.profiles set status = 'pending' where id = tests.c(1);
select tests.login(1);
select tests.eq('room content: back to pending, they can''t',
  (select count(*) from posts where content = 'room 1 only')::text, '0');

select tests.finish();
