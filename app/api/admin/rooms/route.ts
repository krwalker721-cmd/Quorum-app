import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { requireAdmin } from "@/lib/admin/auth";
import { assignUserToCohort, removeUserFromCohort, ROOM_STATUSES, REFUSAL_COPY } from "@/lib/cohorts";
import { checkedInThisWeek } from "@/lib/admin/rooms";
import { logAdminAction, logAdminActions } from "@/lib/admin/log";

// Rooms, for the admin console. Every seat change goes through the database
// functions from migration 038, so the cap and the one-room rule hold here
// exactly as they do everywhere else.

type Person = { id: string; full_name: string | null; username: string | null; email: string | null };

export async function GET(req: Request) {
  const gate = await requireAdmin(req);
  if (!gate.ok) return NextResponse.json({ error: gate.reason }, { status: gate.status });

  const db = createAdminClient();
  const [rooms, seats, requests, approved, cap, auto] = await Promise.all([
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
    db.from("platform_settings").select("value").eq("key", "cohort_auto_assign").maybeSingle(),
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
  const checkedIn = await checkedInThisWeek(db, [...seated]);
  const roomName = new Map((rooms.data ?? []).map((r) => [r.id, r.name]));

  return NextResponse.json({
    capacity: Number(cap.data?.value ?? 12),
    // No row means on (040).
    auto_assign: (auto.data?.value ?? "true").trim().toLowerCase() !== "false",
    rooms: (rooms.data ?? []).map((r) => ({
      ...r,
      checked_in_week: (seats.data ?? []).filter((s) => s.cohort_id === r.id && checkedIn.has(s.user_id)).length,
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
      await logAdminAction(db, gate.admin, {
        action: "room_create",
        cohortId: data?.cohort_id ?? null,
        cohortName: data?.name ?? null,
        details: { status },
      });
      return NextResponse.json({ ok: true, room: data });
    }

    case "rename": {
      const id = body.cohort_id as string | undefined;
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
      if (!id || !name) return NextResponse.json({ error: "missing room or name" }, { status: 400 });
      const { data: before } = await db.from("cohorts").select("name").eq("id", id).maybeSingle();
      if (!before) return NextResponse.json({ error: "room not found" }, { status: 404 });
      const { error } = await db.from("cohorts").update({ name }).eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      await logAdminAction(db, gate.admin, { action: "room_rename", cohortId: id, cohortName: name, details: { from: before.name, to: name } });
      return NextResponse.json({ ok: true });
    }

    case "set_status": {
      const id = body.cohort_id as string | undefined;
      const status = body.status as string | undefined;
      if (!id || !status || !ROOM_STATUSES.includes(status as any)) {
        return NextResponse.json({ error: "missing room or invalid status" }, { status: 400 });
      }
      const { data: before } = await db.from("cohorts").select("status").eq("id", id).maybeSingle();
      if (!before) return NextResponse.json({ error: "room not found" }, { status: 404 });
      const { error } = await db.from("cohorts").update({ status }).eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (before.status !== status) {
        await logAdminAction(db, gate.admin, {
          action: status === "locked" ? "room_lock" : before.status === "locked" && status === "open" ? "room_unlock" : "room_access",
          cohortId: id,
          details: { from: before.status, to: status },
        });
      }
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
      if (!seat.already) {
        await logAdminAction(db, gate.admin, {
          action: seat.movedFrom ? "member_move" : "member_add",
          userId,
          cohortId: seat.cohortId,
          details: seat.movedFrom ? { from_room_id: seat.movedFrom } : {},
        });
      }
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
      await logAdminAction(db, gate.admin, { action: "member_remove", userId, cohortId: result.removedFrom });
      return NextResponse.json({ ok: true, removed_from: result.removedFrom });
    }

    // Delete a room. The admin types its name to confirm. Members move to
    // move_to (through assign_user_to_cohort, cap and all) until it's full;
    // anyone who doesn't fit, or everyone if move_to is null, is unassigned.
    // Posts are archived, not deleted (039).
    case "delete": {
      const id = body.cohort_id as string | undefined;
      const confirm = typeof body.confirm_name === "string" ? body.confirm_name : "";
      const moveTo = typeof body.move_to === "string" && body.move_to ? body.move_to : null;
      if (!id) return NextResponse.json({ error: "missing room" }, { status: 400 });
      const { data: room } = await db.from("cohorts").select("id, name").eq("id", id).maybeSingle();
      if (!room) return NextResponse.json({ error: "room not found" }, { status: 404 });
      if (confirm.trim() !== room.name.trim()) {
        return NextResponse.json({ error: `type the room's name exactly ("${room.name}") to delete it` }, { status: 400 });
      }
      if (moveTo === id) return NextResponse.json({ error: "pick a different room to move members into" }, { status: 400 });
      const { data, error } = await db.rpc("delete_cohort_room", {
        p_cohort_id: id,
        p_move_to: moveTo,
        p_deleted_by: gate.admin.id,
      });
      if (error) {
        console.error("[admin/rooms] delete failed:", { id, error: error.message });
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      if (!data?.ok) {
        const reason = data?.reason ?? "error";
        const msg = reason === "no_target" ? "the room you chose to move members into no longer exists" : refusal(reason);
        return NextResponse.json({ error: msg, reason }, { status: 409 });
      }
      const moved: string[] = data.moved ?? [];
      const unassigned: string[] = data.unassigned ?? [];
      let targetName = "another room";
      if (moveTo) {
        const { data: t } = await db.from("cohorts").select("name").eq("id", moveTo).maybeSingle();
        targetName = t?.name ?? targetName;
      }
      const notes = [
        ...moved.map((user_id) => ({
          user_id,
          kind: "cohort_seated",
          message: `${room.name} was closed; you've been moved to ${targetName}`,
          payload: { cohort_id: moveTo },
        })),
        ...unassigned.map((user_id) => ({
          user_id,
          kind: "cohort_removed",
          message: `${room.name} was closed; an admin will place you in a new room`,
          payload: { cohort_id: id },
        })),
      ];
      if (notes.length) await db.from("notifications").insert(notes);
      await logAdminAction(db, gate.admin, {
        action: "room_delete",
        cohortId: id,
        cohortName: room.name,
        details: {
          moved_to_room_id: moveTo,
          moved_to_room: moveTo ? targetName : null,
          moved: moved.length,
          unassigned: unassigned.length,
          posts_archived: data.posts_archived ?? 0,
        },
      });
      return NextResponse.json({ ok: true, moved, unassigned, posts_archived: data.posts_archived ?? 0 });
    }

    case "decide_request": {
      const id = body.request_id as string | undefined;
      if (!id || typeof body.approve !== "boolean") {
        return NextResponse.json({ error: "missing request or decision" }, { status: 400 });
      }
      const { data: request } = await db.from("cohort_join_requests").select("user_id, cohort_id").eq("id", id).maybeSingle();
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
      await logAdminAction(db, gate.admin, {
        action: body.approve ? "join_request_approve" : "join_request_decline",
        userId: request?.user_id ?? null,
        cohortId: request?.cohort_id ?? null,
        details: { request_id: id },
      });
      return NextResponse.json({ ok: true, ...data });
    }

    // Room lead: one per room, a member of that room. user_id null clears it.
    case "set_lead": {
      const cohortId = body.cohort_id as string | undefined;
      const userId = typeof body.user_id === "string" && body.user_id ? body.user_id : null;
      if (!cohortId) return NextResponse.json({ error: "missing room" }, { status: 400 });
      const { data, error } = await db.rpc("set_room_lead", { p_cohort_id: cohortId, p_user_id: userId });
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (!data?.ok) {
        const msg = data?.reason === "not_in_room" ? "a room lead has to be a member of that room" : data?.reason === "no_room" ? "room not found" : "couldn't set the room lead";
        return NextResponse.json({ error: msg, reason: data?.reason }, { status: 409 });
      }
      const entries = [];
      if (data.previous && data.previous !== userId) {
        entries.push({ action: "room_lead_clear" as const, userId: data.previous as string, cohortId });
      }
      if (userId && data.previous !== userId) entries.push({ action: "room_lead_set" as const, userId, cohortId });
      await logAdminActions(db, gate.admin, entries);
      return NextResponse.json({ ok: true });
    }

    // Room settings (040): the default room size and the auto-assign switch.
    case "settings": {
      const changes: { key: string; value: string }[] = [];
      if (body.capacity !== undefined) {
        const n = Number(body.capacity);
        if (!Number.isInteger(n) || n < 2 || n > 50) {
          return NextResponse.json({ error: "room size must be a whole number from 2 to 50" }, { status: 400 });
        }
        changes.push({ key: "cohort_capacity", value: String(n) });
      }
      if (body.auto_assign !== undefined) {
        if (typeof body.auto_assign !== "boolean") return NextResponse.json({ error: "auto_assign must be on or off" }, { status: 400 });
        changes.push({ key: "cohort_auto_assign", value: body.auto_assign ? "true" : "false" });
      }
      if (!changes.length) return NextResponse.json({ error: "nothing to change" }, { status: 400 });
      const { data: before } = await db.from("platform_settings").select("key, value").in("key", changes.map((c) => c.key));
      const old = new Map((before ?? []).map((r) => [r.key, r.value]));
      const now = new Date().toISOString();
      const { error } = await db
        .from("platform_settings")
        .upsert(changes.map((c) => ({ ...c, updated_at: now })), { onConflict: "key" });
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      await logAdminActions(
        db,
        gate.admin,
        changes
          .filter((c) => old.get(c.key) !== c.value)
          .map((c) => ({
            action: "setting_change" as const,
            details: { key: c.key, from: old.get(c.key) ?? (c.key === "cohort_capacity" ? "12 (default)" : "true (default)"), to: c.value },
          })),
      );
      return NextResponse.json({ ok: true });
    }

    default:
      return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
}
