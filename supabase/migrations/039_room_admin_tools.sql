-- ---------------------------------------------------------------------------
-- 039 — Admin tools for rooms: deleting a room safely, and announcements
--
-- Builds on 038. Nothing here seats anyone on its own: every seat still goes
-- through assign_user_to_cohort(), and the cap trigger still guards every insert.
--
--  1. A third opt-out reason, 'room_deleted', so the admin console can say why
--     someone is unassigned. Like 'removed', the automatic paths leave them be.
--  2. Deleting a room archives it instead of losing it:
--       - cohorts_archive keeps the room row, who was in it and where each of
--         them went, and the room's announcements.
--       - The room's posts get posts.archived_at and stay where they are
--         (posts.cohort_id has no foreign key, so they survive the delete).
--         Members can't read archived posts; admins still can.
--       - Check-ins belong to people, not rooms, so they follow the member
--         and nothing needs archiving.
--     delete_cohort_room() moves members into one other room through
--     assign_user_to_cohort('admin'), oldest seat first, until it's full;
--     anyone who doesn't fit, or every member if no room is chosen, is
--     unassigned with reason 'room_deleted'. Both rooms are locked in
--     room_number order first, the same order auto-assign uses, so a delete
--     and an approval can't deadlock.
--     restore_cohort_room() brings an archived room back (same id, so its
--     posts reattach), empty; an admin re-seats people.
--  3. announcements: pinned notes from admins, aimed at the whole app, every
--     room, or one room. Members read only pinned ones meant for them; only
--     server code (service role) writes.
--
-- RUN AFTER 038. Safe to run twice.
-- ---------------------------------------------------------------------------

-- ============================================================================
-- 1. Opt-out reason: room_deleted
-- ============================================================================
alter table public.profiles drop constraint if exists profiles_cohort_opt_out_reason_check;
alter table public.profiles add constraint profiles_cohort_opt_out_reason_check
  check (cohort_opt_out_reason is null or cohort_opt_out_reason in ('left', 'removed', 'room_deleted'));

create or replace function public.remove_user_from_cohort(p_user_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_from uuid;
begin
  if p_reason is null or p_reason not in ('left', 'removed', 'room_deleted') then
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

-- ============================================================================
-- 2. Archived posts
-- ============================================================================
alter table public.posts add column if not exists archived_at timestamptz;
create index if not exists posts_cohort_archived_idx on public.posts (cohort_id) where archived_at is not null;

-- Same rule as before, minus archived room posts. (Admins keep their own read
-- policy from 038, which doesn't look at archived_at.)
drop policy if exists "Cohort members can view cohort posts" on public.posts;
create policy "Cohort members can view cohort posts" on public.posts
  for select
  using (
    post_type = 'pulse'
    or (post_type = 'cohort' and archived_at is null and cohort_id in (select public.my_cohort_ids()))
  );

-- ============================================================================
-- 3. Announcements
-- ============================================================================
create table if not exists public.announcements (
  id uuid primary key default gen_random_uuid(),
  body text not null,
  target text not null,
  cohort_id uuid references public.cohorts(id) on delete cascade,
  pinned boolean not null default true,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint announcements_body_check check (char_length(btrim(body)) between 1 and 2000),
  constraint announcements_target_check check (target in ('app', 'all_rooms', 'room')),
  constraint announcements_room_check check ((target = 'room') = (cohort_id is not null))
);
create index if not exists announcements_pinned_idx on public.announcements (target, created_at desc) where pinned;
create index if not exists announcements_cohort_idx on public.announcements (cohort_id);

alter table public.announcements enable row level security;
drop policy if exists "announcements_read" on public.announcements;
create policy "announcements_read" on public.announcements
  for select to authenticated
  using (
    private.is_admin(auth.uid())
    or (
      pinned
      and private.is_approved_member(auth.uid())
      and (
        target = 'app'
        or (target = 'all_rooms' and exists (select 1 from public.my_cohort_ids()))
        or (target = 'room' and cohort_id in (select public.my_cohort_ids()))
      )
    )
  );
-- No insert, update or delete policies: only the admin routes (service role) write.
revoke insert, update, delete on public.announcements from anon, authenticated;

-- ============================================================================
-- 4. The archive
-- ============================================================================
create table if not exists public.cohorts_archive (
  id uuid primary key,                         -- the deleted room's own id
  name text not null,
  room_number integer,
  status text,
  description text,
  creator_id uuid,
  created_at timestamp,
  deleted_at timestamptz not null default now(),
  deleted_by uuid,
  moved_to uuid,                               -- the room members were moved into, if any
  members jsonb not null default '[]'::jsonb,  -- [{user_id, joined_at, outcome: moved|unassigned, reason?}]
  announcements jsonb not null default '[]'::jsonb,
  posts_archived integer not null default 0,
  restored_at timestamptz,
  restored_by uuid
);
alter table public.cohorts_archive enable row level security;
drop policy if exists "cohorts_archive_read_admin" on public.cohorts_archive;
create policy "cohorts_archive_read_admin" on public.cohorts_archive
  for select to authenticated
  using (private.is_admin(auth.uid()));
revoke insert, update, delete on public.cohorts_archive from anon, authenticated;

-- ============================================================================
-- 5. Delete a room
-- ============================================================================
-- p_move_to null: everyone is unassigned. Otherwise members move there, oldest
-- seat first, through assign_user_to_cohort; whoever doesn't fit is unassigned.
-- Returns {ok, moved:[uuid], unassigned:[uuid], moved_to, posts_archived}
-- or {ok:false, reason}.
create or replace function public.delete_cohort_room(
  p_cohort_id uuid,
  p_move_to uuid default null,
  p_deleted_by uuid default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.cohorts%rowtype;
  m record;
  v_result jsonb;
  v_members jsonb := '[]'::jsonb;
  v_moved uuid[] := '{}';
  v_unassigned uuid[] := '{}';
  v_posts integer;
  v_announcements jsonb;
begin
  if p_cohort_id is null then
    raise exception 'delete_cohort_room: no room';
  end if;
  if p_move_to = p_cohort_id then
    return jsonb_build_object('ok', false, 'reason', 'same_room');
  end if;

  -- Both rooms, in room_number order (the order pick_open_room locks them in).
  perform 1 from public.cohorts
  where id in (p_cohort_id, p_move_to)
  order by room_number, created_at, id
  for update;

  select * into v_room from public.cohorts where id = p_cohort_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_room');
  end if;
  if p_move_to is not null and not exists (select 1 from public.cohorts where id = p_move_to) then
    return jsonb_build_object('ok', false, 'reason', 'no_target');
  end if;

  for m in
    select user_id, joined_at from public.cohort_members
    where cohort_id = p_cohort_id
    order by joined_at, id
  loop
    v_result := null;
    if p_move_to is not null then
      v_result := public.assign_user_to_cohort(m.user_id, p_move_to, 'admin');
    end if;
    if v_result is not null and coalesce((v_result->>'ok')::boolean, false) then
      v_moved := v_moved || m.user_id;
      v_members := v_members || jsonb_build_object(
        'user_id', m.user_id, 'joined_at', m.joined_at, 'outcome', 'moved');
    else
      perform public.remove_user_from_cohort(m.user_id, 'room_deleted');
      v_unassigned := v_unassigned || m.user_id;
      v_members := v_members || jsonb_build_object(
        'user_id', m.user_id, 'joined_at', m.joined_at, 'outcome', 'unassigned',
        'reason', coalesce(v_result->>'reason', 'not_moved'));
    end if;
  end loop;

  update public.posts set archived_at = now()
  where cohort_id = p_cohort_id and archived_at is null;
  get diagnostics v_posts = row_count;

  select coalesce(jsonb_agg(to_jsonb(a) order by a.created_at), '[]'::jsonb) into v_announcements
  from public.announcements a where a.cohort_id = p_cohort_id;

  insert into public.cohorts_archive (
    id, name, room_number, status, description, creator_id, created_at,
    deleted_at, deleted_by, moved_to, members, announcements, posts_archived)
  values (
    v_room.id, v_room.name, v_room.room_number, v_room.status, v_room.description,
    v_room.creator_id, v_room.created_at, now(), p_deleted_by, p_move_to,
    v_members, v_announcements, v_posts)
  on conflict (id) do update set
    name = excluded.name, room_number = excluded.room_number, status = excluded.status,
    description = excluded.description, deleted_at = excluded.deleted_at,
    deleted_by = excluded.deleted_by, moved_to = excluded.moved_to,
    members = excluded.members, announcements = excluded.announcements,
    posts_archived = excluded.posts_archived, restored_at = null, restored_by = null;

  -- Seats are all gone by now; invites, join requests and room announcements
  -- go with the row (their foreign keys cascade). Posts stay, archived.
  delete from public.cohorts where id = p_cohort_id;

  return jsonb_build_object(
    'ok', true, 'moved', to_jsonb(v_moved), 'unassigned', to_jsonb(v_unassigned),
    'moved_to', p_move_to, 'posts_archived', v_posts);
end $$;

-- ============================================================================
-- 6. Restore an archived room (empty, locked; same id so its posts reattach)
-- ============================================================================
create or replace function public.restore_cohort_room(p_cohort_id uuid, p_restored_by uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v public.cohorts_archive%rowtype;
  v_number integer;
begin
  select * into v from public.cohorts_archive where id = p_cohort_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_archived');
  end if;
  if v.restored_at is not null or exists (select 1 from public.cohorts where id = p_cohort_id) then
    return jsonb_build_object('ok', false, 'reason', 'already_restored');
  end if;
  -- Keep its old number unless a newer room has taken it; then the trigger
  -- hands out the next one.
  if v.room_number is not null and not exists (select 1 from public.cohorts where room_number = v.room_number) then
    v_number := v.room_number;
  end if;
  insert into public.cohorts (id, name, room_number, status, description, creator_id, created_at)
  values (v.id, v.name, v_number, 'locked', v.description, v.creator_id, v.created_at);
  update public.posts set archived_at = null where cohort_id = p_cohort_id;
  insert into public.announcements (id, body, target, cohort_id, pinned, created_by, created_at, updated_at)
  select (a->>'id')::uuid, a->>'body', 'room', p_cohort_id, coalesce((a->>'pinned')::boolean, true),
         (a->>'created_by')::uuid, (a->>'created_at')::timestamptz, now()
  from jsonb_array_elements(v.announcements) a
  on conflict (id) do nothing;
  update public.cohorts_archive set restored_at = now(), restored_by = p_restored_by where id = p_cohort_id;
  return jsonb_build_object('ok', true, 'cohort_id', p_cohort_id);
end $$;

-- Server code only.
revoke execute on function public.remove_user_from_cohort(uuid, text) from public, anon, authenticated;
revoke execute on function public.delete_cohort_room(uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.restore_cohort_room(uuid, uuid) from public, anon, authenticated;
grant execute on function public.remove_user_from_cohort(uuid, text) to service_role;
grant execute on function public.delete_cohort_room(uuid, uuid, uuid) to service_role;
grant execute on function public.restore_cohort_room(uuid, uuid) to service_role;
