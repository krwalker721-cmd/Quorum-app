import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { verifyAdminRequest } from "@/lib/admin/auth";
import { INACTIVE_DAYS, asUtc, isInactive, lastCheckInByUser } from "@/lib/admin/rooms";

export async function GET(req: Request) {
  if (!(await verifyAdminRequest(req))) {
    return NextResponse.json({ error: "locked" }, { status: 401 });
  }
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  const filter = url.searchParams.get("filter") ?? "all";
  // room: a room id, or "unassigned" (approved non-admins without a seat).
  const room = (url.searchParams.get("room") ?? "").trim();

  const admin = createAdminClient();
  let query = admin
    .from("profiles")
    .select(
      "id, full_name, email, username, stage, status, tier, trust_score, created_at, is_admin, what_they_are_building, bio, referred_by, cohort_opt_out_reason, cohort_zero, cohort_zero_at",
    )
    .order("created_at", { ascending: false })
    .limit(500);

  if (filter === "pending") query = query.eq("status", "pending");
  else if (filter === "approved") query = query.eq("status", "approved");
  else if (filter === "suspended") query = query.eq("status", "suspended");
  else if (filter === "tier_free") query = query.eq("tier", "free");
  else if (filter === "tier_member") query = query.eq("tier", "member");
  else if (filter === "tier_partner") query = query.eq("tier", "partner");
  else if (filter === "cohort_zero") query = query.eq("cohort_zero", true);

  const [seatsRes, roomsRes] = await Promise.all([
    admin.from("cohort_members").select("user_id, cohort_id, joined_at, is_lead"),
    admin.from("cohorts").select("id, name"),
  ]);
  if (seatsRes.error) return NextResponse.json({ error: seatsRes.error.message }, { status: 500 });
  const seatOf = new Map((seatsRes.data ?? []).map((s) => [s.user_id, s.cohort_id]));
  const seatRow = new Map((seatsRes.data ?? []).map((s) => [s.user_id, s]));
  const roomName = new Map((roomsRes.data ?? []).map((r) => [r.id, r.name]));
  if (room === "unassigned") {
    query = query.eq("status", "approved").eq("is_admin", false);
    const seated = [...seatOf.keys()];
    if (seated.length) query = query.not("id", "in", `(${seated.join(",")})`);
  } else if (room) {
    const inRoom = (seatsRes.data ?? []).filter((s) => s.cohort_id === room).map((s) => s.user_id);
    query = query.in("id", inRoom.length ? inRoom : ["00000000-0000-0000-0000-000000000000"]);
  }

  if (q) {
    query = query.or(`full_name.ilike.%${q}%,email.ilike.%${q}%,username.ilike.%${q}%`);
  }

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // hydrate last_active from sessions (best-effort)
  const ids = (data ?? []).map((d: any) => d.id);
  const lastActiveMap = new Map<string, string>();
  if (ids.length) {
    const { data: sess } = await admin
      .from("sessions")
      .select("user_id, created_at")
      .in("user_id", ids)
      .order("created_at", { ascending: false });
    (sess ?? []).forEach((s: any) => {
      if (!lastActiveMap.has(s.user_id)) lastActiveMap.set(s.user_id, s.created_at);
    });
  }

  // Inactive: seated, no named check-in for INACTIVE_DAYS+ days.
  const seatedIds = ids.filter((id: string) => seatOf.has(id));
  const lastCheckIn = await lastCheckInByUser(admin, seatedIds);

  // Who referred them, by name, for the approval queue.
  const referrerIds = [...new Set((data ?? []).map((u: any) => u.referred_by).filter(Boolean))] as string[];
  const referrers = new Map<string, string>();
  if (referrerIds.length) {
    const { data: refs } = await admin.from("profiles").select("id, full_name, username").in("id", referrerIds);
    for (const r of refs ?? []) referrers.set(r.id, r.full_name?.trim() || (r.username ? `@${r.username}` : "a member"));
  }

  const users = (data ?? []).map((u: any) => {
    const cohortId = seatOf.get(u.id) ?? null;
    return {
      ...u,
      last_active_at: lastActiveMap.get(u.id) ?? null,
      room_id: cohortId,
      room_name: cohortId ? roomName.get(cohortId) ?? null : null,
      is_room_lead: seatRow.get(u.id)?.is_lead === true,
      last_check_in_at: asUtc(lastCheckIn.get(u.id)),
      inactive: cohortId ? isInactive(asUtc(seatRow.get(u.id)?.joined_at), asUtc(lastCheckIn.get(u.id))) : false,
      referred_by_name: u.referred_by ? referrers.get(u.referred_by) ?? "unknown member" : null,
    };
  });

  return NextResponse.json({
    users,
    inactive_days: INACTIVE_DAYS,
    rooms: (roomsRes.data ?? []).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
  });
}
