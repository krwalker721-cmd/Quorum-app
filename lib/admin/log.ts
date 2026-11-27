import type { SupabaseClient } from "@supabase/supabase-js";
import type { AdminSession } from "@/lib/admin/auth";

// The admin action log (040, table admin_actions): who did what, when, to which
// member or room. Append-only; admins read it in the console.
//
// Written after an action succeeds. A failed write never undoes the action;
// it's reported to the server log so a gap can be found.

export type AdminAction =
  | "approve"
  | "reject"
  | "suspend"
  | "unsuspend"
  | "delete_user"
  | "change_tier"
  | "room_create"
  | "room_rename"
  | "room_lock"
  | "room_unlock"
  | "room_access"
  | "room_delete"
  | "member_add"
  | "member_move"
  | "member_remove"
  | "join_request_approve"
  | "join_request_decline"
  | "room_lead_set"
  | "room_lead_clear"
  | "announcement_create"
  | "announcement_pin"
  | "announcement_unpin"
  | "announcement_delete"
  | "cohort_zero_set"
  | "cohort_zero_clear"
  | "setting_change";

export type LogEntry = {
  action: AdminAction;
  userId?: string | null;
  /** Names as they are now; pass them when the row is about to disappear. */
  userName?: string | null;
  cohortId?: string | null;
  cohortName?: string | null;
  details?: Record<string, unknown>;
};

function nameOf(p: { full_name?: string | null; username?: string | null; email?: string | null } | null | undefined) {
  if (!p) return null;
  return p.full_name?.trim() || (p.username ? `@${p.username}` : null) || p.email || null;
}

export async function logAdminActions(db: SupabaseClient, admin: AdminSession, entries: LogEntry[]): Promise<void> {
  if (!entries.length) return;
  try {
    const userIds = [...new Set(entries.filter((e) => e.userId && !e.userName).map((e) => e.userId!))];
    const roomIds = [...new Set(entries.filter((e) => e.cohortId && !e.cohortName).map((e) => e.cohortId!))];
    const [people, rooms] = await Promise.all([
      userIds.length
        ? db.from("profiles").select("id, full_name, username, email").in("id", userIds)
        : Promise.resolve({ data: [] as any[] }),
      roomIds.length ? db.from("cohorts").select("id, name").in("id", roomIds) : Promise.resolve({ data: [] as any[] }),
    ]);
    const pName = new Map((people.data ?? []).map((p: any) => [p.id, nameOf(p)]));
    const rName = new Map((rooms.data ?? []).map((r: any) => [r.id, r.name as string]));
    const rows = entries.map((e) => ({
      actor_id: admin.id,
      actor_name: admin.name,
      action: e.action,
      target_user_id: e.userId ?? null,
      target_user_name: e.userName ?? (e.userId ? pName.get(e.userId) ?? null : null),
      cohort_id: e.cohortId ?? null,
      cohort_name: e.cohortName ?? (e.cohortId ? rName.get(e.cohortId) ?? null : null),
      details: { ...(e.details ?? {}), via: `admin console, ${admin.ip}` },
    }));
    const { error } = await db.from("admin_actions").insert(rows);
    if (error) console.error("[admin log] write failed; actions not logged:", { error: error.message, rows });
  } catch (e) {
    console.error("[admin log] write threw; actions not logged:", e, entries);
  }
}

export function logAdminAction(db: SupabaseClient, admin: AdminSession, entry: LogEntry): Promise<void> {
  return logAdminActions(db, admin, [entry]);
}
