-- ---------------------------------------------------------------------------
-- 040 — Room admin tools, part B: room leads, Cohort Zero, the auto-assign
-- switch, room size, and a log of every admin action
--
-- Builds on 038 and 039. Seats still go only through assign_user_to_cohort();
-- this migration adds one early exit to it (the switch) and nothing else.
--
--  1. Room lead. cohort_members.is_lead, at most one per room (partial unique
--     index). It lives on the seat, so a move or removal drops it by itself.
--     set_room_lead() (server only) sets or clears it. public.is_room_lead(uid)
--     answers yes/no for profile pages without revealing which room.
--  2. Cohort Zero. profiles.cohort_zero (+ cohort_zero_at). Members can't set
--     it on themselves (profiles guard). Query later:
--       select id, email from profiles where cohort_zero;
--  3. Auto-assign switch. platform_settings 'cohort_auto_assign' = 'true' |
--     'false'; no row means on. Anything else raises, so nobody is seated on a
--     guess. When off, assign_user_to_cohort(…, 'auto') returns
--     {ok:false, reason:'auto_assign_off'} and the member stays unassigned.
--  4. Room size. Already one setting read by both the function and the cap
--     trigger (038: private.cohort_capacity(), key 'cohort_capacity'). Nothing
--     changes here: the trigger only counts on insert or move, so lowering it
--     never removes anyone, it only blocks new seats. The admin route writes it.
--  5. admin_actions: an append-only log of admin actions (who, what, when, which
--     member or room). Admins read it; only server code writes it. Separate
--     from 022's admin_change_log, which is a Buildathon field-diff log written
--     by triggers.
--
-- RUN AFTER 039. Safe to run twice.
-- ---------------------------------------------------------------------------

-- ============================================================================
-- 1. Room lead
-- ============================================================================
alter table public.cohort_members add column if not exists is_lead boolean not null default false;
create unique index if not exists cohort_members_one_lead_per_room
  on public.cohort_members (cohort_id) where is_lead;

-- p_user_id null clears the room's lead. The person must hold a seat in that room.
create or replace function public.set_room_lead(p_cohort_id uuid, p_user_id uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_prev uuid;
begin
  perform 1 from public.cohorts where id = p_cohort_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_room');
  end if;
  if p_user_id is not null and not exists (
    select 1 from public.cohort_members where cohort_id = p_cohort_id and user_id = p_user_id
  ) then
    return jsonb_build_object('ok', false, 'reason', 'not_in_room');
  end if;
  select user_id into v_prev from public.cohort_members where cohort_id = p_cohort_id and is_lead;
  update public.cohort_members set is_lead = false where cohort_id = p_cohort_id and is_lead;
  if p_user_id is not null then
    update public.cohort_members set is_lead = true where cohort_id = p_cohort_id and user_id = p_user_id;
  end if;
  return jsonb_build_object('ok', true, 'lead', p_user_id, 'previous', v_prev);
end $$;

-- Profile pages: yes or no, without saying which room.
create or replace function public.is_room_lead(p_user_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.cohort_members cm
    join public.profiles p on p.id = cm.user_id
    where cm.user_id = p_user_id and cm.is_lead and p.status = 'approved'
  )
$$;

-- ============================================================================
-- 2. Cohort Zero
-- ============================================================================
alter table public.profiles add column if not exists cohort_zero boolean not null default false;
alter table public.profiles add column if not exists cohort_zero_at timestamptz;
create index if not exists profiles_cohort_zero_idx on public.profiles (id) where cohort_zero;

-- 038's guard, plus the two Cohort Zero columns.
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
    new.cohort_zero := false;
    new.cohort_zero_at := null;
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
  new.cohort_zero           := old.cohort_zero;
  new.cohort_zero_at        := old.cohort_zero_at;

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
-- 3. The auto-assign switch
-- ============================================================================
create or replace function private.cohort_auto_assign_on()
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v text;
begin
  select value into v from public.platform_settings where key = 'cohort_auto_assign';
  if v is null then
    return true;
  end if;
  v := lower(btrim(v));
  if v = 'true' then
    return true;
  elsif v = 'false' then
    return false;
  end if;
  raise exception 'cohort_auto_assign setting is invalid: %', v;  -- fail closed
end $$;
revoke execute on function private.cohort_auto_assign_on() from public, anon, authenticated;

-- 038's assign_user_to_cohort, unchanged except for the switch check.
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
  -- The global switch (040). Off: approval and the sign-in safety net leave
  -- people unassigned. Join links, invites, requests and admins still work.
  if p_via = 'auto' and not private.cohort_auto_assign_on() then
    return jsonb_build_object('ok', false, 'reason', 'auto_assign_off');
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

-- ============================================================================
-- 5. Admin action log
-- ============================================================================
create table if not exists public.admin_actions (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  actor_id uuid,                 -- the admin's account; no FK, the log outlives accounts
  actor_name text not null,
  action text not null,
  target_user_id uuid,
  target_user_name text,         -- names as they were at the time
  cohort_id uuid,
  cohort_name text,
  details jsonb not null default '{}'::jsonb,
  constraint admin_actions_action_check check (action in (
    'approve', 'reject', 'suspend', 'unsuspend', 'delete_user', 'change_tier',
    'room_create', 'room_rename', 'room_lock', 'room_unlock', 'room_access', 'room_delete',
    'member_add', 'member_move', 'member_remove', 'join_request_approve', 'join_request_decline',
    'room_lead_set', 'room_lead_clear',
    'announcement_create', 'announcement_pin', 'announcement_unpin', 'announcement_delete',
    'cohort_zero_set', 'cohort_zero_clear',
    'setting_change'
  ))
);
create index if not exists admin_actions_created_idx on public.admin_actions (created_at desc);
create index if not exists admin_actions_user_idx on public.admin_actions (target_user_id, created_at desc);
create index if not exists admin_actions_cohort_idx on public.admin_actions (cohort_id, created_at desc);

alter table public.admin_actions enable row level security;
drop policy if exists "admin_actions_read_admins" on public.admin_actions;
create policy "admin_actions_read_admins" on public.admin_actions
  for select to authenticated
  using (private.is_admin(auth.uid()));
revoke insert, update, delete, truncate on public.admin_actions from anon, authenticated;
grant select, insert on public.admin_actions to service_role;
revoke update, delete, truncate on public.admin_actions from service_role;

create or replace function private.admin_actions_append_only()
returns trigger language plpgsql set search_path = public as $$
begin
  raise exception 'The admin action log is append-only.';
end $$;
drop trigger if exists admin_actions_append_only_trigger on public.admin_actions;
create trigger admin_actions_append_only_trigger
  before update or delete on public.admin_actions
  for each row execute function private.admin_actions_append_only();

-- Server code only.
revoke execute on function public.assign_user_to_cohort(uuid, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.set_room_lead(uuid, uuid) from public, anon, authenticated;
grant execute on function public.assign_user_to_cohort(uuid, uuid, text, text) to service_role;
grant execute on function public.set_room_lead(uuid, uuid) to service_role;
grant execute on function public.is_room_lead(uuid) to authenticated, service_role;
