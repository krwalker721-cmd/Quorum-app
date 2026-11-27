import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { requireAdmin } from "@/lib/admin/auth";
import { assignUserToCohort, removeUserFromCohort, ROOM_STATUSES, REFUSAL_COPY } from "@/lib/cohorts";

// Rooms, for the admin console. Every seat change goes through the database
// functions from migration 038, so the cap and the one-room rule hold here
// exactly as they do everywhere else.

type Person = { id: string; full_name: string | null; username: string | null; email: string | null };

export async function GET(req: Request) {
  const gate = await requireAdmin(req);
  if (!gate.ok) return NextResponse.json({ error: gate.reason }, { status: gate.status });

  const db = createAdminClient();
  const [rooms, seats, requests, approved, cap] = await Promise.all([
    db.from("cohorts").select("id, name, room_number, status, description, created_at").order("room_number"),
    db.from("cohort_members").select("cohort_id, user_id, joined_at"),
    db
      .from("cohort_join_requests")
      .select("id, cohort_id, user_id, status, created_at")
      .eq("status", "pending")
      .order("created_at"),
    db
      .from("profiles")
      .select("id, full_name, username, email, is_admin, cohort_opt_out, cohort_opt_out_reason")
      .eq("status", "approved"),
    db.from("platform_settings").select("value").eq("key", "cohort_capacity").maybeSingle(),
  ]);
  const failed = [rooms, seats, requests, approved].find((r) => r.error);
  if (failed?.error) return NextResponse.json({ error: failed.error.message }, { status: 500 });

  const people = new Map<string, Person>();
  for (const p of approved.data ?? []) people.set(p.id, p as Person);
  // Requesters and seat holders are approved, but look up any stragglers.
  const missing = [
    ...new Set([...(requests.data ?? []).map((r) => r.user_id), ...(seats.data ?? []).map((s) => s.user_id)]),
  ].filter((id) => id && !people.has(id));
  if (missing.length) {
    const { data } = await db.from("profiles").select("id, full_name, username, email").in("id", missing);
    for (const p of data ?? []) people.set(p.id, p as Person);
  }

  const seated = new Set((seats.data ?? []).map((s) => s.user_id));
  const roomName = new Map((rooms.data ?? []).map((r) => [r.id, r.name]));

  return NextResponse.json({
    capacity: Number(cap.data?.value ?? 12),
    rooms: (rooms.data ?? []).map((r) => ({
      ...r,
      members: (seats.data ?? [])
        .filter((s) => s.cohort_id === r.id)
        .map((s) => ({ ...people.get(s.user_id), id: s.user_id, joined_at: s.joined_at })),
    })),
    // Approved members without a seat. Admins never take one, so they're left out.
    unassigned: (approved.data ?? [])
      .filter((p) => !p.is_admin && !seated.has(p.id))
      .map((p) => ({
        id: p.id,
        full_name: p.full_name,
        username: p.username,
        email: p.email,
        opted_out: p.cohort_opt_out === true,
        opt_out_reason: p.cohort_opt_out_reason,
      })),
    requests: (requests.data ?? []).map((r) => ({
      ...r,
      room_name: roomName.get(r.cohort_id) ?? "—",
      person: people.get(r.user_id) ?? null,
      current_room: (seats.data ?? []).find((s) => s.user_id === r.user_id)?.cohort_id ?? null,
    })),
  });
}

function refusal(reason: string) {
  const copy = REFUSAL_COPY[reason];
  return copy ? `${copy.title}. ${copy.body}` : reason;
}

export async function POST(req: Request) {
  const gate = await requireAdmin(req);
  if (!gate.ok) return NextResponse.json({ error: gate.reason }, { status: gate.status });

  const body = await req.json().catch(() => ({}) as Record<string, unknown>);
  const action = body.action as string | undefined;
  const db = createAdminClient();

  switch (action) {
    case "create": {
      const status = (body.status as string) ?? "open";
      if (!ROOM_STATUSES.includes(status as any)) return NextResponse.json({ error: "invalid status" }, { status: 400 });
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
      const { data, error } = await db.rpc("create_cohort_room", {
        p_name: name || null,
        p_status: status,
        p_description: typeof body.description === "string" ? body.description.slice(0, 400) : null,
        p_created_by: gate.admin.id,
      });
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json({ ok: true, room: data });
    }

    case "rename": {
      const id = body.cohort_id as string | undefined;
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
      if (!id || !name) return NextResponse.json({ error: "missing room or name" }, { status: 400 });
      const { error } = await db.from("cohorts").update({ name }).eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json({ ok: true });
    }

    case "set_status": {
      const id = body.cohort_id as string | undefined;
      const status = body.status as string | undefined;
      if (!id || !status || !ROOM_STATUSES.includes(status as any)) {
        return NextResponse.json({ error: "missing room or invalid status" }, { status: 400 });
      }
      const { error } = await db.from("cohorts").update({ status }).eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json({ ok: true });
    }

    // Add an unassigned member, or move a seated one. Same function, cap and all.
    case "seat": {
      const userId = body.user_id as string | undefined;
      const cohortId = body.cohort_id as string | undefined;
      if (!userId || !cohortId) return NextResponse.json({ error: "missing member or room" }, { status: 400 });
      const seat = await assignUserToCohort(db, userId, { cohortId, via: "admin" });
      if (!seat.ok) {
        return NextResponse.json({ error: refusal(seat.reason), reason: seat.reason }, { status: 409 });
      }
      await db.from("notifications").insert({
        user_id: userId,
        kind: "cohort_seated",
        message: seat.movedFrom ? "an admin moved you to a new room" : "an admin placed you in a room",
        payload: { cohort_id: seat.cohortId },
      });
      return NextResponse.json({ ok: true, cohort_id: seat.cohortId, moved_from: seat.movedFrom });
    }

    // Take a member out of their room. They become unassigned and stay that
    // way until an admin seats them again.
    case "remove": {
      const userId = body.user_id as string | undefined;
      if (!userId) return NextResponse.json({ error: "missing member" }, { status: 400 });
      const result = await removeUserFromCohort(db, userId, "removed");
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: 500 });
      if (result.removedFrom) {
        await db.from("notifications").insert({
          user_id: userId,
          kind: "cohort_removed",
          message: "an admin removed you from your room",
          payload: { cohort_id: result.removedFrom },
        });
      }
      return NextResponse.json({ ok: true, removed_from: result.removedFrom });
    }

    case "decide_request": {
      const id = body.request_id as string | undefined;
      if (!id || typeof body.approve !== "boolean") {
        return NextResponse.json({ error: "missing request or decision" }, { status: 400 });
      }
      const { data, error } = await db.rpc("decide_cohort_join_request", {
        p_request_id: id,
        p_approve: body.approve,
      });
      if (error) {
        console.error("[admin/rooms] join request decision failed:", { id, error: error.message });
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      if (!data?.ok) {
        return NextResponse.json({ error: refusal(data?.reason ?? "error"), reason: data?.reason }, { status: 409 });
      }
      return NextResponse.json({ ok: true, ...data });
    }

    default:
      return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
}
