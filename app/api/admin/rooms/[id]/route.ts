import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { requireAdmin } from "@/lib/admin/auth";
import { nyWeekStart, utcNaive } from "@/lib/time/newYork";
import {
  INACTIVE_DAYS,
  isInactive,
  asUtc,
  checkedInThisWeek,
  lastActiveByUser,
  lastCheckInByUser,
  personName,
  roomCapacity,
  type PersonLite,
} from "@/lib/admin/rooms";

// One room, for the admin console: everything in it, read only. The admin
// isn't a member and takes no seat; this reads with the service role behind
// the admin check. Changes go through POST /api/admin/rooms.

export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  const gate = await requireAdmin(req);
  if (!gate.ok) return NextResponse.json({ error: gate.reason }, { status: gate.status });
  const { id } = await props.params;

  const db = createAdminClient();
  const { data: room, error: roomErr } = await db
    .from("cohorts")
    .select("id, name, room_number, status, description, created_at")
    .eq("id", id)
    .maybeSingle();
  if (roomErr) return NextResponse.json({ error: roomErr.message }, { status: 500 });
  if (!room) return NextResponse.json({ error: "room not found" }, { status: 404 });

  const [capacity, seatsRes, allSeatsRes, roomsRes, approvedRes, postsRes, annRes] = await Promise.all([
    roomCapacity(db),
    db.from("cohort_members").select("user_id, joined_at, is_lead").eq("cohort_id", id).order("joined_at"),
    db.from("cohort_members").select("cohort_id, user_id"),
    db.from("cohorts").select("id, name, room_number, status").order("room_number"),
    db
      .from("profiles")
      .select("id, full_name, username, email, is_admin, cohort_opt_out_reason")
      .eq("status", "approved")
      .limit(2000),
    db
      .from("posts")
      .select("id, author_id, content, room_type, tag, is_anonymous, created_at, parent_post_id, reply_count")
      .eq("post_type", "cohort")
      .eq("cohort_id", id)
      .order("created_at", { ascending: false })
      .limit(300),
    db
      .from("announcements")
      .select("id, body, target, cohort_id, pinned, created_at")
      .or(`cohort_id.eq.${id},target.eq.all_rooms`)
      .order("created_at", { ascending: false }),
  ]);
  const failed = [seatsRes, allSeatsRes, roomsRes, approvedRes, postsRes, annRes].find((r) => r.error);
  if (failed?.error) return NextResponse.json({ error: failed.error.message }, { status: 500 });

  const seats = seatsRes.data ?? [];
  const memberIds = seats.map((s) => s.user_id);
  const posts = postsRes.data ?? [];
  const topIds = posts.filter((p) => !p.parent_post_id).map((p) => p.id);

  // Weekly check-in rate: the last 8 weeks, Monday to Sunday New York time.
  const WEEKS = 8;
  const weekStarts: string[] = [];
  let cursor = new Date(nyWeekStart());
  for (let i = 0; i < WEEKS; i++) {
    weekStarts.push(cursor.toISOString());
    // A moment before this Monday is in last week; its Monday is the next start.
    cursor = new Date(nyWeekStart(new Date(cursor.getTime() - 60_000)));
  }
  const oldest = weekStarts[weekStarts.length - 1];

  const [lastActive, lastCheckIn, thisWeek, repliesRes, checkInsRes, weeklyRes] = await Promise.all([
    lastActiveByUser(db, memberIds),
    lastCheckInByUser(db, memberIds),
    checkedInThisWeek(db, memberIds),
    topIds.length
      ? db.from("post_replies").select("id, post_id, author_id, content, created_at").in("post_id", topIds)
      : Promise.resolve({ data: [] as any[], error: null }),
    memberIds.length
      ? db
          .from("check_ins")
          .select("id, user_id, decision, last_week_rating, blocker, weekly_win, created_at")
          .in("user_id", memberIds)
          .eq("is_anonymous", false)
          .order("created_at", { ascending: false })
          .limit(200)
      : Promise.resolve({ data: [] as any[], error: null }),
    memberIds.length
      ? db
          .from("check_ins")
          .select("user_id, created_at")
          .in("user_id", memberIds)
          .eq("is_anonymous", false)
          .gte("created_at", utcNaive(oldest))
          .limit(5000)
      : Promise.resolve({ data: [] as any[], error: null }),
  ]);

  // For each week: current members seated by that week's end, and how many of
  // them checked in that week. Seat history isn't kept, so it's today's members.
  const ms = (ts: string | null | undefined) => (ts ? new Date(asUtc(ts)!).getTime() : NaN);
  const weekly = weekStarts.map((start, i) => {
    const from = new Date(start).getTime();
    const to = i === 0 ? Date.now() + 1 : new Date(weekStarts[i - 1]).getTime();
    const seated = seats.filter((s) => ms(s.joined_at) < to).map((s) => s.user_id);
    const did = new Set(
      (weeklyRes.data ?? [])
        .filter((c: any) => {
          const at = ms(c.created_at);
          return at >= from && at < to && seated.includes(c.user_id);
        })
        .map((c: any) => c.user_id),
    );
    return { week_start: start, checked_in: did.size, members: seated.length };
  });

  // Everyone we need a name for: members, post and reply authors.
  const people = new Map<string, PersonLite>();
  for (const p of approvedRes.data ?? []) people.set(p.id, p as PersonLite);
  const wanted = new Set<string>([
    ...memberIds,
    ...posts.map((p) => p.author_id),
    ...(repliesRes.data ?? []).map((r: any) => r.author_id),
  ]);
  const missing = [...wanted].filter((x) => x && !people.has(x));
  if (missing.length) {
    const { data } = await db.from("profiles").select("id, full_name, username, email").in("id", missing);
    for (const p of data ?? []) people.set(p.id, p as PersonLite);
  }
  const author = (uid: string | null, anonymous?: boolean | null) =>
    anonymous ? "anonymous" : personName(uid ? people.get(uid) : null);

  // Replies: child posts (parent_post_id) and post_replies rows, under their post.
  const replies = new Map<string, { id: string; author: string; content: string; created_at: string | null }[]>();
  const push = (pid: string, r: { id: string; author: string; content: string; created_at: string | null }) => {
    if (!replies.has(pid)) replies.set(pid, []);
    replies.get(pid)!.push(r);
  };
  for (const p of posts) {
    if (p.parent_post_id) {
      push(p.parent_post_id, { id: p.id, author: author(p.author_id, p.is_anonymous), content: p.content, created_at: asUtc(p.created_at) });
    }
  }
  for (const r of repliesRes.data ?? []) {
    push(r.post_id, { id: r.id, author: author(r.author_id), content: r.content, created_at: asUtc(r.created_at) });
  }
  for (const list of replies.values()) list.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));

  // One stream, newest first: posts (with their thread) and check-ins.
  const activity = [
    ...posts
      .filter((p) => !p.parent_post_id)
      .map((p) => ({
        kind: "post" as const,
        id: p.id,
        at: asUtc(p.created_at),
        author: author(p.author_id, p.is_anonymous),
        room_type: p.room_type,
        tag: p.tag,
        content: p.content,
        replies: replies.get(p.id) ?? [],
      })),
    ...(checkInsRes.data ?? []).map((c: any) => ({
      kind: "check_in" as const,
      id: c.id,
      at: asUtc(c.created_at),
      author: author(c.user_id),
      weekly_win: c.weekly_win,
      decision: c.decision,
      blocker: c.blocker,
      last_week_rating: c.last_week_rating,
    })),
  ].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));

  const counts = new Map<string, number>();
  for (const s of allSeatsRes.data ?? []) counts.set(s.cohort_id, (counts.get(s.cohort_id) ?? 0) + 1);
  const seatOf = new Map((allSeatsRes.data ?? []).map((s) => [s.user_id, s.cohort_id]));
  const roomName = new Map((roomsRes.data ?? []).map((r) => [r.id, r.name]));

  return NextResponse.json({
    capacity,
    room: { ...room, member_count: memberIds.length, checked_in_week: thisWeek.size },
    members: seats.map((s) => ({
      ...(people.get(s.user_id) ?? { id: s.user_id }),
      id: s.user_id,
      joined_at: asUtc(s.joined_at),
      last_active_at: asUtc(lastActive.get(s.user_id)),
      last_check_in_at: asUtc(lastCheckIn.get(s.user_id)),
      checked_in_week: thisWeek.has(s.user_id),
      is_lead: s.is_lead === true,
      inactive: isInactive(asUtc(s.joined_at), asUtc(lastCheckIn.get(s.user_id))),
    })),
    inactive_days: INACTIVE_DAYS,
    weekly,
    activity,
    announcements: (annRes.data ?? []).map((a) => ({ ...a, scope: a.target === "room" ? "this room" : "all rooms" })),
    // For the move picker: every room with its count.
    rooms: (roomsRes.data ?? []).map((r) => ({ ...r, member_count: counts.get(r.id) ?? 0 })),
    // For "add a person": approved non-admins, unassigned first.
    candidates: (approvedRes.data ?? [])
      .filter((p) => !p.is_admin && seatOf.get(p.id) !== id)
      .map((p) => {
        const current = seatOf.get(p.id) ?? null;
        return {
          id: p.id,
          full_name: p.full_name,
          username: p.username,
          email: p.email,
          current_room_id: current,
          current_room_name: current ? roomName.get(current) ?? "another room" : null,
          opt_out_reason: current ? null : p.cohort_opt_out_reason,
        };
      })
      .sort((a, b) => Number(!!a.current_room_id) - Number(!!b.current_room_id) || personName(a).localeCompare(personName(b))),
  });
}
