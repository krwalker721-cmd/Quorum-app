import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { requireAdmin } from "@/lib/admin/auth";

// The admin action log (040), newest first. ?before=<id> pages back;
// ?action=, ?user_id=, ?cohort_id= narrow it.
export async function GET(req: Request) {
  const gate = await requireAdmin(req);
  if (!gate.ok) return NextResponse.json({ error: gate.reason }, { status: gate.status });

  const url = new URL(req.url);
  const before = Number(url.searchParams.get("before"));
  const action = url.searchParams.get("action");
  const userId = url.searchParams.get("user_id");
  const cohortId = url.searchParams.get("cohort_id");
  const PAGE = 100;

  let q = createAdminClient()
    .from("admin_actions")
    .select("id, created_at, actor_name, action, target_user_id, target_user_name, cohort_id, cohort_name, details")
    .order("id", { ascending: false })
    .limit(PAGE + 1);
  if (Number.isFinite(before) && before > 0) q = q.lt("id", before);
  if (action) q = q.eq("action", action);
  if (userId) q = q.eq("target_user_id", userId);
  if (cohortId) q = q.eq("cohort_id", cohortId);

  const { data, error } = await q;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const rows = data ?? [];
  return NextResponse.json({
    entries: rows.slice(0, PAGE),
    next_before: rows.length > PAGE ? rows[PAGE - 1].id : null,
  });
}
