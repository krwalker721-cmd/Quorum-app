-- ---------------------------------------------------------------------------
-- 038 — Rooms (cohorts): who gets in, the cap of 12, leaving and removing
--
-- Owner, 2026-11-27: approved members are placed into rooms of exactly 12.
-- Only admins manage rooms. Every seat is handed out by the database, through
-- one function, under locks, and the cap is enforced again by a trigger so no
-- path can overfill a room.
--
--  1. Lock down. Members can no longer insert, delete or edit cohort_members,
--     create or edit rooms, or edit invites. Only server code (service role)
--     calls the functions below. Join requests can only be filed as pending.
--  2. The cap. assign_user_to_cohort() takes a per-user advisory lock, then
--     locks each candidate room (SELECT ... FOR UPDATE) before counting. The
--     trigger cohort_members_guard locks the room again and refuses the 13th
--     seat, a seat for anyone not approved, and a seat for an admin. The cap
--     lives in one place: private.cohort_capacity() (platform_settings key
--     'cohort_capacity', default 12). A setting that can't be read raises, so
--     nobody is seated on a guess.
--  3. One flag. cohorts.status is the only source of truth:
--       open         auto-assign may fill it; join links work
--       invite_only  only invites, join requests and admins seat people
--       locked       only an admin can seat people
--     is_open becomes a generated column (status = 'open') so old readers
--     keep working and nothing can write it.
--  4. One room per person: a unique index on cohort_members(user_id).
--  5. Admins never hold seats (removed here; refused by the trigger; removed
--     again if someone is made an admin later).
--  6. Leaving or being removed sets profiles.cohort_opt_out, which the
--     automatic paths respect. Only an admin seat (admin add/move, or an
--     approved join request) clears it.
--  7. Rooms are numbered: room_number 1, 2, 3… and named "Room N" unless an
--     admin renames them. The old creator trigger that seated the creator is
--     gone, along with the member-level kick (is_creator).
--  8. Pending, suspended (or any non-approved) members lose their seat the
--     moment their status changes, and my_cohort_ids() only answers for
--     approved members, so room posts and check-ins stay closed to them.
--
-- RUN AFTER 037. Safe to run twice.
-- ---------------------------------------------------------------------------

-- ============================================================================
-- Profiles: the opt-out, kept out of members' hands
-- ============================================================================
alter table public.profiles add column if not exists cohort_opt_out boolean not null default false;
alter table public.profiles add column if not exists cohort_opt_out_at timestamptz;
alter table public.profiles add column if not exists cohort_opt_out_reason text;
alter table public.profiles drop constraint if exists profiles_cohort_opt_out_reason_check;
alter table public.profiles add constraint profiles_cohort_opt_out_reason_check
  check (cohort_opt_out_reason is null or cohort_opt_out_reason in ('left', 'removed'));

-- Same guard as before, plus the three opt-out columns: a member clearing
-- their own opt-out would let the safety net seat them again.
create or replace function public.profiles_guard_privileged_columns()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if tg_op = 'INSERT' then
    if auth.uid() is null or auth.uid() <> new.id then
      return new;  -- service role (trigger, webhook, admin route)
    end if;
    new.status     := 'pending';
    new.tier       := 'free';
    new.is_admin   := false;
    new.trust_score := 0;
    new.cohort_opt_out := false;
    new.cohort_opt_out_at := null;
    new.cohort_opt_out_reason := null;
    return new;
  end if;

  if auth.uid() is null or auth.uid() <> old.id then
    -- Service role, or an admin acting on someone else's row. Leave it alone.
    return new;
  end if;

  new.status                := old.status;
  new.tier                  := old.tier;
  new.is_admin              := old.is_admin;
  new.trust_score           := old.trust_score;
  new.stripe_customer_id    := old.stripe_customer_id;
  new.partner_waitlist      := old.partner_waitlist;
  new.trial_ends_at         := old.trial_ends_at;
  new.cohort_opt_out        := old.cohort_opt_out;
  new.cohort_opt_out_at     := old.cohort_opt_out_at;
  new.cohort_opt_out_reason := old.cohort_opt_out_reason;

  -- Founding-seat columns only exist once 008 has run. jsonb_exists() rather
  -- than the `?` operator, which some drivers read as a bind placeholder.
  if jsonb_exists(to_jsonb(old), 'is_founding_member') then
    new.is_founding_member := old.is_founding_member;
  end if;
  if jsonb_exists(to_jsonb(old), 'founding_member_number') then
    new.founding_member_number := old.founding_member_number;
  end if;

  return new;
end; $function$;

-- ============================================================================
-- Cohorts: one status column, numbered rooms
-- ============================================================================
alter table public.cohorts drop constraint if exists cohorts_status_check;
update public.cohorts set status = 'invite_only' where status = 'closed' or status is null;
-- is_open = false used to mean invite-only too; fold it in before it's derived.
do $$ begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'cohorts'
               and column_name = 'is_open' and is_generated = 'NEVER') then
    update public.cohorts set status = 'invite_only' where status = 'open' and is_open = false;
    alter table public.cohorts drop column is_open;
  end if;
end $$;
alter table public.cohorts alter column status set default 'open';
alter table public.cohorts alter column status set not null;
alter table public.cohorts add constraint cohorts_status_check
  check (status in ('open', 'invite_only', 'locked'));
alter table public.cohorts add column if not exists is_open boolean
  generated always as (status = 'open') stored;

alter table public.cohorts add column if not exists room_number integer;
-- Number existing rooms by age.
with numbered as (
  select id, (select coalesce(max(room_number), 0) from public.cohorts)
             + row_number() over (order by created_at, id) as n
  from public.cohorts where room_number is null
)
update public.cohorts c set room_number = numbered.n from numbered where c.id = numbered.id;
create unique index if not exists cohorts_room_number_key on public.cohorts (room_number);
-- Machine names from the old auto-create become readable.
update public.cohorts set name = 'Room ' || room_number
where name is null or btrim(name) = '' or name ~ '^cohort_[0-9]+$';
alter table public.cohorts alter column name set not null;

-- Every new room gets the next number and, unnamed, "Room N". A global
-- advisory lock makes the numbering safe when two rooms are made at once.
create or replace function private.cohorts_number_room()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.room_number is null then
    perform pg_advisory_xact_lock(hashtextextended('quorum:cohort_room_number', 0));
    select coalesce(max(room_number), 0) + 1 into new.room_number from public.cohorts;
  end if;
  if new.name is null or btrim(new.name) = '' then
    new.name := 'Room ' || new.room_number;
  end if;
  return new;
end $$;
drop trigger if exists cohorts_number_room_trigger on public.cohorts;
create trigger cohorts_number_room_trigger
  before insert on public.cohorts
  for each row execute function private.cohorts_number_room();

-- The creator trigger seated whoever made a room. Rooms are made by admins and
-- by the assignment function now, neither of which should take a seat.
drop trigger if exists cohorts_add_creator_trigger on public.cohorts;
drop function if exists public.cohorts_add_creator_as_member();

-- ============================================================================
-- The cap, in one place
-- ============================================================================
create or replace function private.cohort_capacity()
returns integer language plpgsql stable security definer set search_path = public as $$
declare
  v text;
  n integer;
begin
  select value into v from public.platform_settings where key = 'cohort_capacity';
  if v is null then
    return 12;
  end if;
  n := btrim(v)::integer;  -- an unreadable setting raises: fail closed
  if n < 1 then
    raise exception 'cohort_capacity setting is invalid: %', v;
  end if;
  return n;
end $$;

-- ============================================================================
-- cohort_members: clean up, one room each, guarded
-- ============================================================================
-- Nobody but approved, non-admin members holds a seat.
delete from public.cohort_members cm
using public.profiles p
where p.id = cm.user_id and (p.status is distinct from 'approved' or coalesce(p.is_admin, false));
delete from public.cohort_members where user_id is null or cohort_id is null;
-- One room each: keep the earliest seat.
delete from public.cohort_members cm
using public.cohort_members older
where older.user_id = cm.user_id
  and (older.joined_at, older.id) < (cm.joined_at, cm.id);
create unique index if not exists cohort_members_one_room_per_user on public.cohort_members (user_id);
alter table public.cohort_members alter column user_id set not null;
alter table public.cohort_members alter column cohort_id set not null;

-- The member-level kick: its policy, helper and column.
drop policy if exists "Cohort creators can remove members" on public.cohort_members;
drop function if exists public.my_creator_cohort_ids();
alter table public.cohort_members drop column if exists is_creator;

-- Every insert (or move) passes this, whatever path it came from: invites,
-- join links, admin tools, the SQL editor. The room row is locked first, so two
-- seats taken at once are counted one after the other.
create or replace function private.cohort_members_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_status text;
  v_admin boolean;
  v_cap integer;
  v_count integer;
begin
  select status, coalesce(is_admin, false) into v_status, v_admin
  from public.profiles where id = new.user_id;
  if not found then
    raise exception 'cohort_seat: no such member';
  end if;
  if v_status is distinct from 'approved' then
    raise exception 'cohort_seat: only approved members can hold a seat';
  end if;
  if v_admin then
    raise exception 'cohort_seat: admins don''t take seats';
  end if;

  perform 1 from public.cohorts where id = new.cohort_id for update;
  if not found then
    raise exception 'cohort_seat: no such room';
  end if;

  v_cap := private.cohort_capacity();
  select count(*) into v_count
  from public.cohort_members
  where cohort_id = new.cohort_id and id <> new.id;
  if v_count >= v_cap then
    raise exception 'cohort_full: this room already has % members', v_count;
  end if;
  return new;
end $$;
drop trigger if exists cohort_members_guard_trigger on public.cohort_members;
create trigger cohort_members_guard_trigger
  before insert or update of cohort_id, user_id on public.cohort_members
  for each row execute function private.cohort_members_guard();

-- Suspended, back to pending, or made an admin: the seat goes at once.
create or replace function private.profiles_release_cohort_seat()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from 'approved' or coalesce(new.is_admin, false) then
    delete from public.cohort_members where user_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists profiles_release_cohort_seat_trigger on public.profiles;
create trigger profiles_release_cohort_seat_trigger
  after update of status, is_admin on public.profiles
  for each row execute function private.profiles_release_cohort_seat();

-- Room content (posts, check-ins, the roster) is scoped through this helper.
-- Approved members only, as a second lock behind the seat rules above.
create or replace function public.my_cohort_ids()
returns setof uuid
language sql
stable security definer
set search_path to 'public'
as $function$
  select cm.cohort_id
  from public.cohort_members cm
  join public.profiles p on p.id = cm.user_id
  where cm.user_id = auth.uid() and p.status = 'approved';
$function$;

create or replace function private.is_approved_member(uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select p.status = 'approved' from public.profiles p where p.id = uid), false)
$$;

-- ============================================================================
-- RLS
-- ============================================================================
-- cohort_members: read your own seat and your roommates'. No writes: seats are
-- handed out and taken back by the functions below, through the service role.
drop policy if exists "cohort_members_insert_own" on public.cohort_members;
drop policy if exists "cohort_members_delete_own" on public.cohort_members;
drop policy if exists "Users can leave cohorts" on public.cohort_members;

-- Admins read every room without a seat: rosters, room posts and replies, and
-- seated members' named check-ins. Read only; posting still needs a seat.
drop policy if exists "Admins can read every roster" on public.cohort_members;
create policy "Admins can read every roster" on public.cohort_members
  for select to authenticated
  using (private.is_admin(auth.uid()));
drop policy if exists "Admins can read room posts" on public.posts;
create policy "Admins can read room posts" on public.posts
  for select to authenticated
  using (post_type = 'cohort' and private.is_admin(auth.uid()));
drop policy if exists "check_ins_read_admin_named" on public.check_ins;
create policy "check_ins_read_admin_named" on public.check_ins
  for select to authenticated
  using (
    coalesce(is_anonymous, false) = false
    and private.is_admin(auth.uid())
    and exists (select 1 from public.cohort_members cm where cm.user_id = check_ins.user_id)
  );

-- cohorts: approved members can see the list; nobody edits it from the client.
drop policy if exists "cohorts_insert_own" on public.cohorts;
drop policy if exists "cohorts_update_creator" on public.cohorts;
drop policy if exists "cohorts_read_all" on public.cohorts;
drop policy if exists "cohorts_read_approved" on public.cohorts;
create policy "cohorts_read_approved" on public.cohorts
  for select to authenticated
  using (private.is_approved_member(auth.uid()));

-- cohort_invites: a member may create one for their own room (unused, no
-- one else's name on it). Redemption is server-only, so there's no update
-- policy at all.
drop policy if exists "invites_update_consume" on public.cohort_invites;
drop policy if exists "invites_insert_member" on public.cohort_invites;
create policy "invites_insert_member" on public.cohort_invites
  for insert to authenticated
  with check (
    auth.uid() = inviter_id
    and used_by is null and used_at is null
    and cohort_id in (select public.my_cohort_ids())
  );
alter table public.cohort_invites alter column expires_at set default (now() + interval '14 days');

-- cohort_join_requests: an approved member files a pending request for a room
-- that isn't locked, and sees only their own. Admins decide on the server.
drop policy if exists "join_requests_insert_own" on public.cohort_join_requests;
drop policy if exists "join_requests_update_creator" on public.cohort_join_requests;
drop policy if exists "join_requests_read_own_or_creator" on public.cohort_join_requests;
drop policy if exists "join_requests_read_own" on public.cohort_join_requests;
create policy "join_requests_insert_own" on public.cohort_join_requests
  for insert to authenticated
  with check (
    auth.uid() = user_id
    and status = 'pending'
    and private.is_approved_member(auth.uid())
    and exists (select 1 from public.cohorts c where c.id = cohort_id and c.status <> 'locked')
  );
create policy "join_requests_read_own" on public.cohort_join_requests
  for select to authenticated
  using (auth.uid() = user_id);
alter table public.cohort_join_requests add column if not exists decided_at timestamptz;

-- ============================================================================
-- Assignment: the only way into a room
-- ============================================================================
-- The first open room with a free seat, each one locked before it's counted.
-- Rooms are always visited in the same order, so two callers can't deadlock.
create or replace function private.pick_open_room(p_cap integer)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  r record;
  n integer;
begin
  for r in
    select id from public.cohorts where status = 'open' order by room_number, created_at, id
  loop
    perform 1 from public.cohorts where id = r.id and status = 'open' for update;
    if not found then
      continue;
    end if;
    select count(*) into n from public.cohort_members where cohort_id = r.id;
    if n < p_cap then
      return r.id;
    end if;
  end loop;
  return null;
end $$;

-- p_via:
--   'auto'          approval and the sign-in safety net: first open room with
--                   space, or a new room. Skips invite-only and locked rooms.
--   'join_link'     /join/cohort/<id>: that room, only if it's open.
--   'invite'        /invite/<token>: that room, with a valid unused,
--                   unexpired invite; not if the room is locked.
--   'admin'         admin add or move: any room with space; clears opt-out.
--   'join_request'  an admin approving a request: same as 'admin'.
-- The automatic paths ('auto', 'join_link', 'invite') respect the opt-out and
-- never move someone who already has a seat; admin paths move them.
--
-- Returns {ok, cohort_id, created, already, moved_from} or {ok:false, reason}.
-- Raises (and seats nobody) if anything can't be read.
create or replace function public.assign_user_to_cohort(
  p_user_id uuid,
  p_cohort_id uuid default null,
  p_via text default 'auto',
  p_invite_token text default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_cap integer;
  v_status text;
  v_admin boolean;
  v_opt_out boolean;
  v_current uuid;
  v_room_status text;
  v_invite_id uuid;
  v_invite_cohort uuid;
  v_invite_used_by uuid;
  v_invite_expires timestamp;
  v_count integer;
  v_target uuid;
  v_created boolean := false;
begin
  if p_user_id is null then
    raise exception 'assign_user_to_cohort: no user';
  end if;
  if p_via is null or p_via not in ('auto', 'join_link', 'invite', 'admin', 'join_request') then
    raise exception 'assign_user_to_cohort: unknown path %', p_via;
  end if;

  -- One assignment per person at a time.
  perform pg_advisory_xact_lock(hashtextextended('quorum:cohort_user:' || p_user_id::text, 0));

  v_cap := private.cohort_capacity();

  select status, coalesce(is_admin, false), coalesce(cohort_opt_out, false)
  into v_status, v_admin, v_opt_out
  from public.profiles where id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_user');
  end if;
  if v_admin then
    return jsonb_build_object('ok', false, 'reason', 'admin');
  end if;
  if v_status is distinct from 'approved' then
    return jsonb_build_object('ok', false, 'reason', 'not_approved');
  end if;
  -- Eligibility is the lapse rule's own flag (lib/lapse.ts); read, never set.
  if exists (select 1 from public.subscriptions s
             where s.user_id = p_user_id and s.seat_released_at is not null) then
    return jsonb_build_object('ok', false, 'reason', 'not_eligible');
  end if;
  if v_opt_out and p_via in ('auto', 'join_link', 'invite') then
    return jsonb_build_object('ok', false, 'reason', 'opted_out');
  end if;

  select cohort_id into v_current from public.cohort_members where user_id = p_user_id;

  if p_via = 'auto' then
    if v_current is not null then
      return jsonb_build_object('ok', true, 'cohort_id', v_current, 'already', true);
    end if;
    v_target := private.pick_open_room(v_cap);
    if v_target is null then
      -- Only one caller makes a new room at a time; whoever waited looks again
      -- first, so two people arriving together share the new room.
      perform pg_advisory_xact_lock(hashtextextended('quorum:cohort_create', 0));
      v_target := private.pick_open_room(v_cap);
      if v_target is null then
        insert into public.cohorts (status) values ('open') returning id into v_target;
        perform 1 from public.cohorts where id = v_target for update;
        v_created := true;
      end if;
    end if;
  else
    if p_cohort_id is null then
      raise exception 'assign_user_to_cohort: % needs a room', p_via;
    end if;
    select status into v_room_status from public.cohorts where id = p_cohort_id for update;
    if not found then
      return jsonb_build_object('ok', false, 'reason', 'no_room');
    end if;
    if v_current = p_cohort_id then
      return jsonb_build_object('ok', true, 'cohort_id', v_current, 'already', true);
    end if;
    if v_current is not null and p_via in ('join_link', 'invite') then
      return jsonb_build_object('ok', false, 'reason', 'already_in_room', 'cohort_id', v_current);
    end if;
    if p_via = 'join_link' and v_room_status <> 'open' then
      return jsonb_build_object('ok', false, 'reason', v_room_status);
    end if;
    if p_via = 'invite' then
      if v_room_status = 'locked' then
        return jsonb_build_object('ok', false, 'reason', 'locked');
      end if;
      select id, cohort_id, used_by, expires_at
      into v_invite_id, v_invite_cohort, v_invite_used_by, v_invite_expires
      from public.cohort_invites where token = p_invite_token
      for update;
      if not found or v_invite_cohort is distinct from p_cohort_id then
        return jsonb_build_object('ok', false, 'reason', 'invalid_invite');
      end if;
      if v_invite_used_by is not null and v_invite_used_by <> p_user_id then
        return jsonb_build_object('ok', false, 'reason', 'invite_used');
      end if;
      if v_invite_expires is not null and v_invite_expires < (now() at time zone 'utc') then
        return jsonb_build_object('ok', false, 'reason', 'invite_expired');
      end if;
    end if;
    select count(*) into v_count from public.cohort_members where cohort_id = p_cohort_id;
    if v_count >= v_cap then
      return jsonb_build_object('ok', false, 'reason', 'room_full');
    end if;
    v_target := p_cohort_id;
  end if;

  -- Only the admin paths get here with a seat already held: that's a move.
  if v_current is not null then
    delete from public.cohort_members where user_id = p_user_id;
  end if;
  insert into public.cohort_members (user_id, cohort_id) values (p_user_id, v_target);

  if p_via = 'invite' then
    update public.cohort_invites
    set used_by = p_user_id, used_at = (now() at time zone 'utc')
    where id = v_invite_id and used_by is null;
  end if;
  if p_via in ('admin', 'join_request') then
    update public.profiles
    set cohort_opt_out = false, cohort_opt_out_at = null, cohort_opt_out_reason = null
    where id = p_user_id;
  end if;

  return jsonb_build_object(
    'ok', true, 'cohort_id', v_target, 'created', v_created,
    'already', false, 'moved_from', v_current);
end $$;

-- Leaving ('left') or an admin removing someone ('removed'). Either way they
-- end up unassigned and the automatic paths leave them there.
create or replace function public.remove_user_from_cohort(p_user_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_from uuid;
begin
  if p_reason is null or p_reason not in ('left', 'removed') then
    raise exception 'remove_user_from_cohort: unknown reason %', p_reason;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('quorum:cohort_user:' || p_user_id::text, 0));
  delete from public.cohort_members where user_id = p_user_id returning cohort_id into v_from;
  update public.profiles
  set cohort_opt_out = true, cohort_opt_out_at = now(), cohort_opt_out_reason = p_reason
  where id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_user');
  end if;
  return jsonb_build_object('ok', true, 'removed_from', v_from);
end $$;

-- An admin creates a room. Unnamed, it's "Room N".
create or replace function public.create_cohort_room(
  p_name text default null,
  p_status text default 'open',
  p_description text default null,
  p_created_by uuid default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_name text;
  v_number integer;
begin
  insert into public.cohorts (name, status, description, creator_id)
  values (nullif(btrim(coalesce(p_name, '')), ''), coalesce(p_status, 'open'),
          nullif(btrim(coalesce(p_description, '')), ''), p_created_by)
  returning id, name, room_number into v_id, v_name, v_number;
  return jsonb_build_object('ok', true, 'cohort_id', v_id, 'name', v_name, 'room_number', v_number);
end $$;

-- An admin approves or declines a join request. Approving seats them through
-- assign_user_to_cohort (cap and all); if that refuses, the request stays
-- pending and the reason comes back. The member gets a notification either way.
create or replace function public.decide_cohort_join_request(p_request_id uuid, p_approve boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_user uuid;
  v_cohort uuid;
  v_status text;
  v_name text;
  v_result jsonb;
begin
  select user_id, cohort_id, status into v_user, v_cohort, v_status
  from public.cohort_join_requests where id = p_request_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_request');
  end if;
  if v_status <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'already_' || v_status);
  end if;
  select name into v_name from public.cohorts where id = v_cohort;

  if not p_approve then
    update public.cohort_join_requests set status = 'declined', decided_at = now() where id = p_request_id;
    insert into public.notifications (user_id, kind, message, payload)
    values (v_user, 'cohort_request_declined',
            'your request to join ' || coalesce(v_name, 'a room') || ' was declined',
            jsonb_build_object('cohort_id', v_cohort));
    return jsonb_build_object('ok', true, 'status', 'declined');
  end if;

  v_result := public.assign_user_to_cohort(v_user, v_cohort, 'join_request');
  if not coalesce((v_result->>'ok')::boolean, false) then
    return v_result;
  end if;
  update public.cohort_join_requests set status = 'approved', decided_at = now() where id = p_request_id;
  -- Any other pending requests of theirs are moot now.
  update public.cohort_join_requests set status = 'declined', decided_at = now()
  where user_id = v_user and status = 'pending' and id <> p_request_id;
  insert into public.notifications (user_id, kind, message, payload)
  values (v_user, 'cohort_request_approved',
          'you''re in: your request to join ' || coalesce(v_name, 'a room') || ' was approved',
          jsonb_build_object('cohort_id', v_cohort));
  return v_result || jsonb_build_object('status', 'approved');
end $$;

-- Server code only.
revoke execute on function public.assign_user_to_cohort(uuid, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.remove_user_from_cohort(uuid, text) from public, anon, authenticated;
revoke execute on function public.create_cohort_room(text, text, text, uuid) from public, anon, authenticated;
revoke execute on function public.decide_cohort_join_request(uuid, boolean) from public, anon, authenticated;
grant execute on function public.assign_user_to_cohort(uuid, uuid, text, text) to service_role;
grant execute on function public.remove_user_from_cohort(uuid, text) to service_role;
grant execute on function public.create_cohort_room(text, text, text, uuid) to service_role;
grant execute on function public.decide_cohort_join_request(uuid, boolean) to service_role;
revoke execute on function private.pick_open_room(integer) from public, anon, authenticated;
revoke execute on function private.cohort_capacity() from public, anon, authenticated;
grant execute on function private.is_approved_member(uuid) to authenticated;
