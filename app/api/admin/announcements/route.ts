import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { requireAdmin } from "@/lib/admin/auth";
import { logAdminAction } from "@/lib/admin/log";

// Pinned announcements (039): to the whole app, to every room, or to one room.
// Members read them through RLS; only this route writes them.

const TARGETS = ["app", "all_rooms", "room"] as const;
type Target = (typeof TARGETS)[number];

export async function GET(req: Request) {
  const gate = await requireAdmin(req);
  if (!gate.ok) return NextResponse.json({ error: gate.reason }, { status: gate.status });
  const db = createAdminClient();
  const [ann, rooms] = await Promise.all([
    db
      .from("announcements")
      .select("id, body, target, cohort_id, pinned, created_at, updated_at")
      .order("created_at", { ascending: false })
      .limit(200),
    db.from("cohorts").select("id, name, room_number").order("room_number"),
  ]);
  if (ann.error) return NextResponse.json({ error: ann.error.message }, { status: 500 });
  const names = new Map((rooms.data ?? []).map((r) => [r.id, r.name]));
  return NextResponse.json({
    announcements: (ann.data ?? []).map((a) => ({ ...a, room_name: a.cohort_id ? names.get(a.cohort_id) ?? null : null })),
    rooms: rooms.data ?? [],
  });
}

export async function POST(req: Request) {
  const gate = await requireAdmin(req);
  if (!gate.ok) return NextResponse.json({ error: gate.reason }, { status: gate.status });
  const body = await req.json().catch(() => ({}) as Record<string, unknown>);
  const db = createAdminClient();

  switch (body.action) {
    case "create": {
      const text = typeof body.body === "string" ? body.body.trim() : "";
      const target = body.target as Target;
      const cohortId = target === "room" && typeof body.cohort_id === "string" ? body.cohort_id : null;
      if (!text) return NextResponse.json({ error: "write something first" }, { status: 400 });
      if (text.length > 2000) return NextResponse.json({ error: "keep it under 2000 characters" }, { status: 400 });
      if (!TARGETS.includes(target)) return NextResponse.json({ error: "pick who it's for" }, { status: 400 });
      if (target === "room") {
        if (!cohortId) return NextResponse.json({ error: "pick a room" }, { status: 400 });
        const { data: room } = await db.from("cohorts").select("id").eq("id", cohortId).maybeSingle();
        if (!room) return NextResponse.json({ error: "room not found" }, { status: 404 });
      }
      const { data, error } = await db
        .from("announcements")
        .insert({ body: text, target, cohort_id: cohortId, pinned: true, created_by: gate.admin.id })
        .select("id")
        .single();
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      await logAdminAction(db, gate.admin, {
        action: "announcement_create",
        cohortId,
        details: { announcement_id: data.id, target, text: text.slice(0, 200) },
      });
      return NextResponse.json({ ok: true, id: data.id });
    }

    case "pin":
    case "unpin": {
      const id = body.id as string | undefined;
      if (!id) return NextResponse.json({ error: "missing announcement" }, { status: 400 });
      const { data, error } = await db
        .from("announcements")
        .update({ pinned: body.action === "pin", updated_at: new Date().toISOString() })
        .eq("id", id)
        .select("id, target, cohort_id, body");
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (!data?.length) return NextResponse.json({ error: "announcement not found" }, { status: 404 });
      await logAdminAction(db, gate.admin, {
        action: body.action === "pin" ? "announcement_pin" : "announcement_unpin",
        cohortId: data[0].cohort_id,
        details: { announcement_id: id, target: data[0].target, text: String(data[0].body).slice(0, 200) },
      });
      return NextResponse.json({ ok: true });
    }

    case "delete": {
      const id = body.id as string | undefined;
      if (!id) return NextResponse.json({ error: "missing announcement" }, { status: 400 });
      const { data, error } = await db.from("announcements").delete().eq("id", id).select("id, target, cohort_id, body");
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (!data?.length) return NextResponse.json({ error: "announcement not found" }, { status: 404 });
      await logAdminAction(db, gate.admin, {
        action: "announcement_delete",
        cohortId: data[0].cohort_id,
        details: { announcement_id: id, target: data[0].target, text: String(data[0].body).slice(0, 200) },
      });
      return NextResponse.json({ ok: true });
    }

    default:
      return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
}
