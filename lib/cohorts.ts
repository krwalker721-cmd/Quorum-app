import type { SupabaseClient } from "@supabase/supabase-js";

// Rooms (cohorts). Every seat is handed out by the database function
// assign_user_to_cohort (migration 038): it locks the person and the room,
// reads the cap from one setting (default 12), and a trigger enforces the cap
// again on every insert. This file only calls it. Never insert into
// cohort_members from app code.
//
// All of these need a service-role client (createAdminClient); members can't
// call the functions.

export type AssignVia = "auto" | "join_link" | "invite" | "admin" | "join_request";

export type AssignResult =
  | {
      ok: true;
      cohortId: string;
      created: boolean;
      already: boolean;
      movedFrom: string | null;
    }
  | { ok: false; reason: AssignRefusal | "error"; cohortId?: string | null; error?: string };

export type AssignRefusal =
  | "no_user"
  | "admin"
  | "not_approved"
  | "not_eligible"
  | "opted_out"
  | "no_room"
  | "already_in_room"
  | "open"
  | "invite_only"
  | "locked"
  | "invalid_invite"
  | "invite_used"
  | "invite_expired"
  | "room_full"
  | "auto_assign_off"
  | "no_request"
  | "already_approved"
  | "already_declined";

/** What to tell a member when a link or invite didn't seat them. */
export const REFUSAL_COPY: Record<string, { title: string; body: string }> = {
  not_approved: {
    title: "You're not approved yet",
    body: "Rooms open once your application is approved. You'll be placed in a room of 12 founders.",
  },
  not_eligible: {
    title: "Your seat was released",
    body: "Your membership lapsed, so your seat went back to the pool. Renew to be placed in a room again.",
  },
  opted_out: {
    title: "You left your room",
    body: "Since you left, only an admin can seat you in a room again. Ask an admin if you'd like to come back.",
  },
  admin: { title: "Admins don't take seats", body: "You can read every room from the room page." },
  already_in_room: {
    title: "You're already in a room",
    body: "Each founder is in one room. Ask an admin if you'd like to move.",
  },
  invite_only: {
    title: "This room is invite-only",
    body: "You need an invite from someone in the room, or you can request to join from Browse.",
  },
  locked: { title: "This room is closed", body: "It isn't taking new members right now." },
  room_full: { title: "This room is full", body: "It already has as many founders as a room can hold." },
  auto_assign_off: {
    title: "Rooms are assigned by hand right now",
    body: "An admin will place you in a room soon.",
  },
  no_room: { title: "Room not found", body: "That link doesn't match a room." },
  invalid_invite: { title: "Invalid invite", body: "That link doesn't match any invite." },
  invite_used: { title: "Invite already used", body: "Someone else has already claimed this invite." },
  invite_expired: { title: "Invite expired", body: "This invite is no longer valid. Ask for a new one." },
  error: { title: "Something went wrong", body: "We couldn't place you just now. Nothing was changed; try again in a minute." },
};

function fromRpc(data: any): AssignResult {
  if (data && data.ok === true && typeof data.cohort_id === "string") {
    return {
      ok: true,
      cohortId: data.cohort_id,
      created: data.created === true,
      already: data.already === true,
      movedFrom: (data.moved_from as string | null) ?? null,
    };
  }
  if (data && data.ok === false && typeof data.reason === "string") {
    return { ok: false, reason: data.reason as AssignRefusal, cohortId: data.cohort_id ?? null };
  }
  return { ok: false, reason: "error", error: "unexpected response from assign_user_to_cohort" };
}

/**
 * Seat a member. Fails closed: if anything can't be read, nobody is seated,
 * the error is logged, and the result is { ok: false, reason: "error" }. It
 * never throws, so callers can treat placement as best-effort.
 */
export async function assignUserToCohort(
  admin: SupabaseClient,
  userId: string,
  opts: { cohortId?: string | null; via?: AssignVia; inviteToken?: string | null } = {},
): Promise<AssignResult> {
  const via = opts.via ?? "auto";
  try {
    const { data, error } = await admin.rpc("assign_user_to_cohort", {
      p_user_id: userId,
      p_cohort_id: opts.cohortId ?? null,
      p_via: via,
      p_invite_token: opts.inviteToken ?? null,
    });
    if (error) {
      console.error("[cohorts] assign failed; member left unassigned:", { userId, via, error: error.message });
      return { ok: false, reason: "error", error: error.message };
    }
    const result = fromRpc(data);
    if (!result.ok && result.reason === "error") {
      console.error("[cohorts] assign returned nothing usable; member left unassigned:", { userId, via, data });
    }
    return result;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[cohorts] assign threw; member left unassigned:", { userId, via, error: message });
    return { ok: false, reason: "error", error: message };
  }
}

/** Leaving ('left') or an admin removing someone ('removed'). They end up unassigned. */
export async function removeUserFromCohort(
  admin: SupabaseClient,
  userId: string,
  reason: "left" | "removed",
): Promise<{ ok: true; removedFrom: string | null } | { ok: false; error: string }> {
  const { data, error } = await admin.rpc("remove_user_from_cohort", { p_user_id: userId, p_reason: reason });
  if (error) {
    console.error("[cohorts] remove failed:", { userId, reason, error: error.message });
    return { ok: false, error: error.message };
  }
  if (!data?.ok) return { ok: false, error: (data?.reason as string) ?? "remove failed" };
  return { ok: true, removedFrom: (data.removed_from as string | null) ?? null };
}

export type RoomStatus = "open" | "invite_only" | "locked";
export const ROOM_STATUSES: RoomStatus[] = ["open", "invite_only", "locked"];
