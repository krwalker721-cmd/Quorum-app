import type { SupabaseClient } from "@supabase/supabase-js";
import { nyWeekStart, utcNaive } from "@/lib/time/newYork";

// Shared reads for the admin Rooms screens. Server only (service role).
//
// Check-ins: only named ones count. Anonymous check-ins are withheld from
// admins by RLS (014/038), and a per-person "last check-in" built from them
// would say who wrote them, so they're left out of every number here too.

export type PersonLite = { id: string; full_name: string | null; username: string | null; email: string | null };

export function personName(p: Partial<PersonLite> | null | undefined): string {
  if (!p) return "unknown member";
  return p.full_name?.trim() || (p.username ? `@${p.username}` : p.email) || (p.id ?? "").slice(0, 8);
}

export async function roomCapacity(db: SupabaseClient): Promise<number> {
  const { data } = await db.from("platform_settings").select("value").eq("key", "cohort_capacity").maybeSingle();
  const n = Number(data?.value ?? 12);
  return Number.isFinite(n) && n > 0 ? n : 12;
}

/** user_id → latest session time (the "last active" the Users screen already uses). */
export async function lastActiveByUser(db: SupabaseClient, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { data } = await db
    .from("sessions")
    .select("user_id, created_at")
    .in("user_id", ids)
    .order("created_at", { ascending: false })
    .limit(5000);
  for (const s of data ?? []) if (!out.has(s.user_id)) out.set(s.user_id, s.created_at);
  return out;
}

/** user_id → latest named check-in time. */
export async function lastCheckInByUser(db: SupabaseClient, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { data } = await db
    .from("check_ins")
    .select("user_id, created_at")
    .in("user_id", ids)
    .eq("is_anonymous", false)
    .order("created_at", { ascending: false })
    .limit(5000);
  for (const c of data ?? []) if (!out.has(c.user_id)) out.set(c.user_id, c.created_at);
  return out;
}

/** Members (of these) with a named check-in this week, Monday–Sunday New York time. */
export async function checkedInThisWeek(db: SupabaseClient, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length) return out;
  const { data } = await db
    .from("check_ins")
    .select("user_id")
    .in("user_id", ids)
    .eq("is_anonymous", false)
    .gte("created_at", utcNaive(nyWeekStart()));
  for (const c of data ?? []) out.add(c.user_id);
  return out;
}

/** check_ins.created_at has no zone; it's UTC. Give the client a real instant. */
export function asUtc(ts: string | null | undefined): string | null {
  if (!ts) return null;
  return /Z$|[+-]\d{2}:?\d{2}$/.test(ts) ? ts : `${ts}Z`;
}

/** Days without a named check-in before a seated member is flagged inactive. */
export const INACTIVE_DAYS = 7;

/**
 * Seated, and no named check-in for INACTIVE_DAYS or more. Someone who joined
 * less than that long ago and hasn't checked in yet isn't flagged.
 */
export function isInactive(joinedAt: string | null, lastCheckInAt: string | null, now = Date.now()): boolean {
  const limit = now - INACTIVE_DAYS * 86_400_000;
  const since = lastCheckInAt ?? joinedAt;
  if (!since) return false;
  return new Date(since).getTime() <= limit;
}
