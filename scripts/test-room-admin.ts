/* eslint-disable no-console */
// End-to-end checks for the admin room tools (migration 039), against STAGING,
// through the real admin routes of a running staging dev server.
//
//   node scripts/dev-staging.mjs           (in another terminal; port 3100)
//   node scripts/test-room-admin.cjs       [base url, default http://localhost:3100]
//
// Makes throwaway accounts (@cohort.test) and test rooms ("zz test …"), and
// removes all of them at the end, even if a check fails. Other open rooms are
// locked for the length of the run, so auto-assign can only see test rooms,
// and put back afterwards. Refuses to run if staging points at production.
// Signs in as the staging test admin and the staging spectator (a non-admin),
// whose credentials are in .env.staging-admin.local.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";

const ROOT = join(__dirname, "..");
const BASE = process.argv[2] || "http://localhost:3100";
const results: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) =>
  results.push({ name, ok, detail: ok ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail) });

function envFile(file: string): Record<string, string> {
  try {
    const out: Record<string, string> = {};
    for (const line of readFileSync(join(ROOT, file), "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2].replace(/^"|"$/g, "");
    }
    return out;
  } catch {
    return {};
  }
}
const ref = (url?: string) => url?.match(/^https?:\/\/([a-z0-9]+)\.supabase\.co/)?.[1] ?? null;

const env = envFile(".env.staging.local");
const creds = envFile(".env.staging-admin.local");
const stagingRef = ref(env.NEXT_PUBLIC_SUPABASE_URL);
const prodRef = ref(envFile(".env.local").NEXT_PUBLIC_SUPABASE_URL);
if (!stagingRef || !env.SUPABASE_SERVICE_ROLE_KEY || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) throw new Error("staging settings missing");
if (stagingRef === prodRef) throw new Error(`REFUSING: staging points at production (${prodRef})`);
const URL_ = `https://${stagingRef}.supabase.co`;
const ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const db = createClient(URL_, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

// A signed-in session, as the browser would send it: @supabase/ssr's own cookies.
async function signIn(email: string, password: string): Promise<{ cookie: string; client: SupabaseClient }> {
  const jar = new Map<string, string>();
  const ssr = createServerClient(URL_, ANON, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (list: { name: string; value: string }[]) => list.forEach(({ name, value }) => (value ? jar.set(name, value) : jar.delete(name))),
    },
  });
  const { error } = await ssr.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`sign in failed for a test account: ${error.message}`);
  const client = createClient(URL_, ANON, { auth: { persistSession: false } });
  await client.auth.signInWithPassword({ email, password });
  return { cookie: [...jar].map(([n, v]) => `${n}=${encodeURIComponent(v)}`).join("; "), client };
}

type Who = { cookie?: string; code?: string };
async function call(who: Who, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (who.cookie) headers.cookie = who.cookie;
  if (who.code) headers["x-admin-code"] = who.code;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json: json as any };
}

const PREFIX = `rt${Date.now().toString(36)}`;
const made: string[] = [];
const PASSWORD = `Rt-${Math.random().toString(36).slice(2)}-${Date.now()}`;

async function makeUser(n: number, opts: { approved?: boolean; meta?: Record<string, unknown> } = {}) {
  const email = `${PREFIX}-${n}@cohort.test`;
  const { data, error } = await db.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    user_metadata: { full_name: `Room Test ${n}`, ...(opts.meta ?? {}) },
  });
  if (error || !data.user) throw new Error(`createUser: ${error?.message}`);
  made.push(data.user.id);
  if (opts.approved !== false) {
    const { error: e2 } = await db.from("profiles").update({ status: "approved" }).eq("id", data.user.id);
    if (e2) throw new Error(e2.message);
  }
  return { id: data.user.id, email };
}

async function seatCount(roomId: string) {
  const { count } = await db.from("cohort_members").select("user_id", { count: "exact", head: true }).eq("cohort_id", roomId);
  return count ?? 0;
}
async function roomOf(userId: string) {
  const { data } = await db.from("cohort_members").select("cohort_id").eq("user_id", userId).maybeSingle();
  return (data?.cohort_id as string | undefined) ?? null;
}

let savedOpen: string[] = [];
// Room settings as they were before the run, put back by cleanup (null: no row).
let savedSettings: Map<string, string | null> | null = null;
const startedAt = new Date().toISOString();
const testRooms: string[] = [];
const announcementIds: string[] = [];

async function main() {
  console.log(`room admin checks: staging project ${stagingRef}, server ${BASE}`);
  const admin: Who = { ...(await signIn(creds.STAGING_ADMIN_EMAIL, creds.STAGING_ADMIN_PASSWORD)), code: creds.STAGING_ADMIN_CODE };
  const spectatorSession = await signIn(creds.STAGING_SPECTATOR_EMAIL, creds.STAGING_SPECTATOR_PASSWORD);
  const spectator: Who = { cookie: spectatorSession.cookie, code: creds.STAGING_ADMIN_CODE };

  const { data: settingRows } = await db.from("platform_settings").select("key, value").in("key", ["cohort_capacity", "cohort_auto_assign"]);
  savedSettings = new Map<string, string | null>([["cohort_capacity", null], ["cohort_auto_assign", null]]);
  for (const r of settingRows ?? []) savedSettings.set(r.key, r.value);

  // Lock every real open room for the run.
  const { data: open } = await db.from("cohorts").select("id").eq("status", "open");
  savedOpen = (open ?? []).map((r) => r.id);
  if (savedOpen.length) await db.from("cohorts").update({ status: "locked" }).in("id", savedOpen);

  // --- Rooms, through the API ------------------------------------------------
  const mk = async (name: string, status = "open") => {
    const r = await call(admin, "POST", "/api/admin/rooms", { action: "create", name: `zz test ${name} ${PREFIX}`, status });
    if (r.status !== 200) throw new Error(`create room: ${JSON.stringify(r)}`);
    testRooms.push(r.json.room.cohort_id);
    return r.json.room.cohort_id as string;
  };
  const FULL = await mk("full");
  const SRC = await mk("source");
  const TGT = await mk("target");
  const LOCK = await mk("lock");
  check("admin creates rooms", testRooms.length === 4);

  const users = [];
  for (let i = 1; i <= 30; i++) users.push(await makeUser(i));
  const seat = (u: string, room: string) => call(admin, "POST", "/api/admin/rooms", { action: "seat", user_id: u, cohort_id: room });
  for (const u of users.slice(0, 12)) await seat(u.id, FULL);
  for (const u of users.slice(12, 17)) await seat(u.id, SRC);
  for (const u of users.slice(17, 27)) await seat(u.id, TGT);
  check("setup: full room has 12, source 5, target 10", (await seatCount(FULL)) === 12 && (await seatCount(SRC)) === 5 && (await seatCount(TGT)) === 10, [
    await seatCount(FULL),
    await seatCount(SRC),
    await seatCount(TGT),
  ]);

  // 1. Add to a full room.
  const lone = users[27];
  const add = await seat(lone.id, FULL);
  check("add to a full room: refused (409)", add.status === 409, add);
  check("add to a full room: clear message", /full/i.test(add.json.error ?? ""), add.json.error);
  check("add to a full room: still 12, person still unassigned", (await seatCount(FULL)) === 12 && (await roomOf(lone.id)) === null);

  // 2. Move to a full room.
  const mover = users[12];
  const mv = await seat(mover.id, FULL);
  check("move to a full room: refused (409)", mv.status === 409 && /full/i.test(mv.json.error ?? ""), mv);
  check("move to a full room: they stay where they were", (await roomOf(mover.id)) === SRC);

  // Room detail shows the full flag for pickers.
  const det = await call(admin, "GET", `/api/admin/rooms/${SRC}`);
  const fullRow = det.json.rooms?.find((r: any) => r.id === FULL);
  check("room detail: move picker shows the full room at 12/12", fullRow?.member_count === 12 && det.json.capacity === 12, fullRow);

  // 3. Remove: unassigned, and still unassigned after they load the app.
  const removed = users[17];
  const rm = await call(admin, "POST", "/api/admin/rooms", { action: "remove", user_id: removed.id });
  check("remove: ok", rm.status === 200 && rm.json.removed_from === TGT, rm);
  const removedSession = await signIn(removed.email, PASSWORD);
  const page = await fetch(`${BASE}/cohort`, { headers: { cookie: removedSession.cookie }, redirect: "manual" });
  await fetch(`${BASE}/feed`, { headers: { cookie: removedSession.cookie }, redirect: "manual" });
  check("remove: their app pages load", page.status < 500, page.status);
  check("remove: still unassigned after reloading (no auto-reassign)", (await roomOf(removed.id)) === null);
  const { data: rp } = await db.from("profiles").select("cohort_opt_out, cohort_opt_out_reason").eq("id", removed.id).single();
  check("remove: marked removed", rp?.cohort_opt_out === true && rp?.cohort_opt_out_reason === "removed", rp);
  const una = await call(admin, "GET", "/api/admin/users?room=unassigned");
  check("member list: unassigned filter includes them", una.json.users?.some((u: any) => u.id === removed.id && u.room_name === null), una.status);
  const tgtList = await call(admin, "GET", `/api/admin/users?room=${TGT}`);
  check(
    "member list: room filter returns that room with its name",
    tgtList.json.users?.length === 9 && tgtList.json.users.every((u: any) => u.room_id === TGT && u.room_name?.includes("target")),
    tgtList.json.users?.length,
  );

  // Check-ins and posts in the source room, for the detail view and the archive.
  const src0 = users[12].id;
  await db.from("check_ins").insert([
    { user_id: src0, weekly_win: "shipped the thing", decision: "keep going", is_anonymous: false },
    { user_id: users[13].id, weekly_win: "secret", is_anonymous: true },
  ]);
  const { data: post } = await db
    .from("posts")
    .insert({ author_id: src0, content: `room post ${PREFIX}`, post_type: "cohort", cohort_id: SRC, room_type: "update" })
    .select("id")
    .single();
  const ov = await call(admin, "GET", "/api/admin/rooms");
  const srcRow = ov.json.rooms?.find((r: any) => r.id === SRC);
  check("overview: checked in this week counts named check-ins only (1 of 5)", srcRow?.checked_in_week === 1, srcRow?.checked_in_week);
  check("overview: unassigned count present", typeof ov.json.unassigned?.length === "number");
  const d2 = await call(admin, "GET", `/api/admin/rooms/${SRC}`);
  check("room detail: post and named check-in in the stream", d2.json.activity?.some((a: any) => a.kind === "post" && a.content.includes(PREFIX)) && d2.json.activity?.some((a: any) => a.kind === "check_in" && a.weekly_win === "shipped the thing"));
  check("room detail: anonymous check-in not shown", !d2.json.activity?.some((a: any) => a.weekly_win === "secret"));
  const m0 = d2.json.members?.find((m: any) => m.id === src0);
  check("room detail: member has joined, last check-in", !!m0?.joined_at && !!m0?.last_check_in_at && m0.checked_in_week === true, m0);
  check("room detail: add list puts unassigned first", d2.json.candidates?.[0]?.current_room_id === null);

  // 4. Delete with "move members" into a room that can't take them all.
  // Target has 9 now (one removed), so 3 of the source's 5 fit.
  const wrong = await call(admin, "POST", "/api/admin/rooms", { action: "delete", cohort_id: SRC, confirm_name: "nope", move_to: TGT });
  check("delete: wrong name refused", wrong.status === 400 && (await seatCount(SRC)) === 5, wrong);
  const { data: srcRoom } = await db.from("cohorts").select("name").eq("id", SRC).single();
  const del = await call(admin, "POST", "/api/admin/rooms", { action: "delete", cohort_id: SRC, confirm_name: srcRoom!.name, move_to: TGT });
  check("delete: ok", del.status === 200, del);
  check("delete: 3 moved, 2 overflow to unassigned", del.json.moved?.length === 3 && del.json.unassigned?.length === 2, del.json);
  check("delete: target now exactly 12", (await seatCount(TGT)) === 12, await seatCount(TGT));
  const overflow: string[] = del.json.unassigned ?? [];
  const { data: ovp } = await db.from("profiles").select("id, cohort_opt_out_reason").in("id", overflow);
  check(
    "delete: overflow unassigned with reason room_deleted",
    overflow.length === 2 && (await Promise.all(overflow.map(roomOf))).every((r) => r === null) && (ovp ?? []).every((p) => p.cohort_opt_out_reason === "room_deleted"),
    ovp,
  );
  check("delete: oldest seats moved first", del.json.moved?.includes(users[12].id) && del.json.moved?.includes(users[13].id), del.json.moved);
  const { data: gone } = await db.from("cohorts").select("id").eq("id", SRC).maybeSingle();
  const { data: arch } = await db.from("cohorts_archive").select("members, posts_archived, moved_to").eq("id", SRC).maybeSingle();
  const { data: archivedPost } = await db.from("posts").select("archived_at").eq("id", post!.id).maybeSingle();
  check("delete: room gone", !gone);
  check("delete: archived with its 5 members and where they went", (arch?.members as any[])?.length === 5 && arch?.moved_to === TGT, arch);
  check("delete: posts archived, not deleted", !!archivedPost?.archived_at && arch?.posts_archived === 1, archivedPost);
  const { count: ciCount } = await db.from("check_ins").select("id", { count: "exact", head: true }).eq("user_id", src0);
  check("delete: check-ins kept (they follow the member)", ciCount === 1);
  // A moved member can't read the archived post from their new room.
  const movedSession = await signIn(users[12].email, PASSWORD);
  const { data: seenPost } = await movedSession.client.from("posts").select("id").eq("id", post!.id);
  check("delete: archived post hidden from members", (seenPost ?? []).length === 0, seenPost);

  // 5. Lock: auto-assign skips it.
  const lockRes = await call(admin, "POST", "/api/admin/rooms", { action: "set_status", cohort_id: LOCK, status: "locked" });
  check("lock: ok", lockRes.status === 200, lockRes);
  const auto1 = await makeUser(31);
  const { data: a1 } = await db.rpc("assign_user_to_cohort", { p_user_id: auto1.id, p_via: "auto" });
  check("lock: auto-assign skips the locked room", a1?.ok === true && a1.cohort_id !== LOCK, a1);
  if (a1?.cohort_id && a1.created) testRooms.push(a1.cohort_id);
  // Put the new room it made out of the way so the next check sees only LOCK.
  if (a1?.created) await db.from("cohorts").update({ status: "locked" }).eq("id", a1.cohort_id);
  const unlock = await call(admin, "POST", "/api/admin/rooms", { action: "set_status", cohort_id: LOCK, status: "open" });
  const auto2 = await makeUser(32);
  const { data: a2 } = await db.rpc("assign_user_to_cohort", { p_user_id: auto2.id, p_via: "auto" });
  check("unlock: auto-assign uses it again", unlock.status === 200 && a2?.cohort_id === LOCK, a2);
  if (a2?.created) testRooms.push(a2.cohort_id);

  // Rename.
  const ren = await call(admin, "POST", "/api/admin/rooms", { action: "rename", cohort_id: LOCK, name: `zz test renamed ${PREFIX}` });
  const { data: renamed } = await db.from("cohorts").select("name").eq("id", LOCK).single();
  check("rename: ok", ren.status === 200 && renamed?.name === `zz test renamed ${PREFIX}`);

  // Announcements: whole app, all rooms, one room; pin/unpin/delete.
  const ann = async (target: string, cohort_id?: string) => {
    const r = await call(admin, "POST", "/api/admin/announcements", { action: "create", target, cohort_id, body: `${target} note ${PREFIX}` });
    if (r.json.id) announcementIds.push(r.json.id);
    return r;
  };
  const aApp = await ann("app");
  const aAll = await ann("all_rooms");
  const aRoom = await ann("room", LOCK);
  const aBad = await call(admin, "POST", "/api/admin/announcements", { action: "create", target: "room", body: "no room" });
  check("announcements: create to app / all rooms / one room", [aApp, aAll, aRoom].every((r) => r.status === 200), [aApp, aAll, aRoom]);
  check("announcements: one room needs a room", aBad.status === 400);
  const inLock = await signIn(auto2.email, PASSWORD); // seated in LOCK
  const inTgt = movedSession; // seated in TGT
  const read = async (c: SupabaseClient) =>
    ((await c.from("announcements").select("id").like("body", `%${PREFIX}%`)).data ?? []).map((r: any) => r.id).sort();
  const sees = (ids: string[], ...want: string[]) => JSON.stringify(ids) === JSON.stringify([...want].sort());
  check("announcements: member in the room sees app + all rooms + that room", sees(await read(inLock.client), aApp.json.id, aAll.json.id, aRoom.json.id), await read(inLock.client));
  check("announcements: member of another room doesn't see that room's", sees(await read(inTgt.client), aApp.json.id, aAll.json.id), await read(inTgt.client));
  check("announcements: unassigned member sees only the app one", sees(await read(removedSession.client), aApp.json.id), await read(removedSession.client));
  const roomPage = await fetch(`${BASE}/cohort/${LOCK}`, { headers: { cookie: inLock.cookie }, redirect: "manual" });
  const html = await roomPage.text();
  check("announcements: room page shows the pinned room note", roomPage.status === 200 && html.includes(`room note ${PREFIX}`) && html.includes(`all_rooms note ${PREFIX}`), roomPage.status);
  const unpin = await call(admin, "POST", "/api/admin/announcements", { action: "unpin", id: aRoom.json.id });
  check("announcements: unpinned ones disappear for members", unpin.status === 200 && !(await read(inLock.client)).includes(aRoom.json.id));
  const delA = await call(admin, "POST", "/api/admin/announcements", { action: "delete", id: aAll.json.id });
  const { data: stillThere } = await db.from("announcements").select("id").eq("id", aAll.json.id).maybeSingle();
  check("announcements: delete removes it", delA.status === 200 && !stillThere);

  // Approval queue: application answers.
  const referrer = users[0];
  const pend = await makeUser(33, { approved: false, meta: { what_they_are_building: `widget co ${PREFIX}`, stage: "seed" } });
  const { error: pendErr } = await db
    .from("profiles")
    .update({ bio: "ten years in logistics", referred_by: referrer.id, what_they_are_building: `widget co ${PREFIX}`, stage: "seed" })
    .eq("id", pend.id);
  if (pendErr) throw new Error(`pending fixture: ${pendErr.message}`);
  const pq = await call(admin, "GET", `/api/admin/users?filter=pending&q=${PREFIX}`);
  const pu = pq.json.users?.find((u: any) => u.id === pend.id);
  check(
    "approval queue: shows building, stage, bio, signup date, referrer",
    pu?.what_they_are_building === `widget co ${PREFIX}` && pu?.stage === "seed" && pu?.bio === "ten years in logistics" && !!pu?.created_at && pu?.referred_by_name === "Room Test 1",
    pu,
  );


  // ===========================================================================
  // PART B
  // ===========================================================================
  const { data: tgtSeats } = await db.from("cohort_members").select("user_id, joined_at").eq("cohort_id", TGT).order("joined_at");
  const tgtIds = (tgtSeats ?? []).map((x) => x.user_id);
  const emailOf = new Map(users.map((u) => [u.id, u.email]));
  const usernameOf = async (id: string) => (await db.from("profiles").select("username").eq("id", id).single()).data?.username as string;

  // B1. Room lead.
  const leadA = tgtIds[0];
  const leadB = tgtIds[1];
  const l1 = await call(admin, "POST", "/api/admin/rooms", { action: "set_lead", cohort_id: TGT, user_id: leadA });
  const l2 = await call(admin, "POST", "/api/admin/rooms", { action: "set_lead", cohort_id: TGT, user_id: leadB });
  const { data: leads } = await db.from("cohort_members").select("user_id").eq("cohort_id", TGT).eq("is_lead", true);
  check("lead: set, then changed; one lead per room", l1.status === 200 && l2.status === 200 && leads?.length === 1 && leads[0].user_id === leadB, leads);
  const lOut = await call(admin, "POST", "/api/admin/rooms", { action: "set_lead", cohort_id: TGT, user_id: lone.id });
  check("lead: someone outside the room is refused", lOut.status === 409, lOut);
  const viewer = await signIn(emailOf.get(tgtIds[5])!, PASSWORD);
  const leadProfile = await (await fetch(`${BASE}/profile/${await usernameOf(leadB)}`, { headers: { cookie: viewer.cookie } })).text();
  check("lead: badge on their profile", leadProfile.includes("Room lead"));
  const tgtPage = await (await fetch(`${BASE}/cohort/${TGT}`, { headers: { cookie: viewer.cookie } })).text();
  check("lead: badge in the room", tgtPage.includes('title="Room lead"'));
  const det3 = await call(admin, "GET", `/api/admin/rooms/${TGT}`);
  check("lead: admin room page shows who", det3.json.members?.find((m: any) => m.id === leadB)?.is_lead === true);
  const lClear = await call(admin, "POST", "/api/admin/rooms", { action: "set_lead", cohort_id: TGT, user_id: null });
  const { count: leadCount } = await db.from("cohort_members").select("user_id", { count: "exact", head: true }).eq("cohort_id", TGT).eq("is_lead", true);
  check("lead: admin removes it", lClear.status === 200 && leadCount === 0);
  // A lead who is moved stops being lead.
  await call(admin, "POST", "/api/admin/rooms", { action: "set_lead", cohort_id: TGT, user_id: leadA });
  const freeSeatMove = await call(admin, "POST", "/api/admin/rooms", { action: "seat", user_id: leadA, cohort_id: LOCK });
  const { data: leadAfter } = await db.from("cohort_members").select("is_lead, cohort_id").eq("user_id", leadA).single();
  check("lead: moving the lead drops the badge", freeSeatMove.status === 200 && leadAfter?.cohort_id === LOCK && leadAfter.is_lead === false, leadAfter);

  // B2. Cohort Zero.
  const zero = [users[0].id, users[1].id, users[2].id];
  const z1 = await call(admin, "POST", "/api/admin/users/action", { action: "cohort_zero", ids: zero, value: true });
  check("cohort zero: bulk tag", z1.status === 200 && z1.json.changed === 3, z1);
  const z1again = await call(admin, "POST", "/api/admin/users/action", { action: "cohort_zero", ids: zero, value: true });
  check("cohort zero: tagging again changes nothing", z1again.json.changed === 0, z1again);
  const zList = await call(admin, "GET", `/api/admin/users?filter=cohort_zero&q=${PREFIX}`);
  check("cohort zero: member list filter", zList.json.users?.length === 3 && zList.json.users.every((u: any) => u.cohort_zero), zList.json.users?.length);
  const zProfile = await (await fetch(`${BASE}/profile/${await usernameOf(users[0].id)}`, { headers: { cookie: viewer.cookie } })).text();
  check("cohort zero: badge on their profile", zProfile.includes("Cohort Zero"));
  const z2 = await call(admin, "POST", "/api/admin/users/action", { action: "cohort_zero", id: users[2].id, value: false });
  const { data: zq } = await db.from("profiles").select("id").eq("cohort_zero", true).in("id", zero);
  check("cohort zero: remove one; easy to query", z2.status === 200 && zq?.length === 2, zq);
  const self = await viewer.client.from("profiles").update({ cohort_zero: true }).eq("id", tgtIds[5]);
  const { data: selfRow } = await db.from("profiles").select("cohort_zero").eq("id", tgtIds[5]).single();
  check("cohort zero: a member can't tag themselves", selfRow?.cohort_zero === false, { error: self.error?.message });

  // B3. Inactive (7+ days without a named check-in).
  const oldCheckIn = tgtIds[2];
  const oldJoin = tgtIds[3];
  const fresh = tgtIds[4];
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString().replace("Z", "");
  await db.from("check_ins").insert({ user_id: oldCheckIn, weekly_win: "old", is_anonymous: false, created_at: tenDaysAgo });
  await db.from("cohort_members").update({ joined_at: tenDaysAgo }).eq("user_id", oldJoin);
  await db.from("check_ins").insert({ user_id: tgtIds[6], weekly_win: "recent", is_anonymous: false });
  const det4 = await call(admin, "GET", `/api/admin/rooms/${TGT}`);
  const flag = (id: string) => det4.json.members?.find((m: any) => m.id === id)?.inactive;
  check("inactive: last check-in 10 days ago is flagged", flag(oldCheckIn) === true);
  check("inactive: seated 10 days, never checked in, is flagged", flag(oldJoin) === true);
  check("inactive: joined today, no check-in yet, isn't", flag(fresh) === false);
  check("inactive: checked in this week isn't", flag(tgtIds[6]) === false);
  const uInactive = await call(admin, "GET", `/api/admin/users?room=${TGT}`);
  const ui = (id: string) => uInactive.json.users?.find((u: any) => u.id === id)?.inactive;
  check("inactive: member list flags the same people", ui(oldCheckIn) === true && ui(oldJoin) === true && ui(fresh) === false);

  // B4. Weekly check-in rate. This week: tgtIds[6] (above) + tgtIds[7]; last
  // week: tgtIds[8] (named) and tgtIds[9] (anonymous: not counted). Last
  // week's members are those seated by then: only oldJoin.
  await db.from("check_ins").insert({ user_id: tgtIds[7], weekly_win: "this week", is_anonymous: false });
  const lastWeek = new Date(new Date(det4.json.weekly[0].week_start).getTime() - 2 * 86_400_000).toISOString().replace("Z", "");
  await db.from("cohort_members").update({ joined_at: lastWeek }).in("user_id", [tgtIds[8], tgtIds[9]]);
  await db.from("check_ins").insert([
    { user_id: tgtIds[8], weekly_win: "last week", is_anonymous: false, created_at: lastWeek },
    { user_id: tgtIds[9], weekly_win: "anon", is_anonymous: true, created_at: lastWeek },
  ]);
  const det5 = await call(admin, "GET", `/api/admin/rooms/${TGT}`);
  const [w0, w1] = det5.json.weekly ?? [];
  const roomSize = det5.json.members?.length;
  // Expected from the rows themselves: TGT members with a named check-in since Monday.
  const nowIds = (det5.json.members ?? []).map((m: any) => m.id);
  const { data: weekRows } = await db
    .from("check_ins")
    .select("user_id")
    .in("user_id", nowIds)
    .eq("is_anonymous", false)
    .gte("created_at", det5.json.weekly[0].week_start.replace("Z", ""));
  const expectWeek = new Set((weekRows ?? []).map((r) => r.user_id)).size;
  check(`check-in rate: this week ${w0?.checked_in}/${w0?.members} (expect ${expectWeek}/${roomSize})`, expectWeek >= 2 && w0?.checked_in === expectWeek && w0?.members === roomSize, det5.json.weekly);
  check(`check-in rate: last week ${w1?.checked_in}/${w1?.members} (expect 1/3: seated by then, named only)`, w1?.checked_in === 1 && w1?.members === 3, w1);
  check("check-in rate: 8 weeks, newest first, Mondays", det5.json.weekly?.length === 8 && det5.json.weekly.every((w: any, i: number, a: any[]) => i === 0 || w.week_start < a[i - 1].week_start));

  // B5. Global auto-assign switch.
  const off = await call(admin, "POST", "/api/admin/rooms", { action: "settings", auto_assign: false });
  const ovOff = await call(admin, "GET", "/api/admin/rooms");
  const auto3 = await makeUser(34);
  const { data: a3 } = await db.rpc("assign_user_to_cohort", { p_user_id: auto3.id, p_via: "auto" });
  check("switch off: saved, shown", off.status === 200 && ovOff.json.auto_assign === false, off);
  check("switch off: auto-assign leaves them unassigned", a3?.ok === false && a3.reason === "auto_assign_off" && (await roomOf(auto3.id)) === null, a3);
  const auto3Session = await signIn(auto3.email, PASSWORD);
  await fetch(`${BASE}/cohort`, { headers: { cookie: auto3Session.cookie }, redirect: "manual" });
  check("switch off: still unassigned after loading the app", (await roomOf(auto3.id)) === null);
  const pendingApprove = await makeUser(35, { approved: false });
  const ap = await call(admin, "POST", "/api/admin/users/action", { action: "approve", id: pendingApprove.id });
  check("switch off: approval works but leaves them unassigned", ap.status === 200 && (await roomOf(pendingApprove.id)) === null, ap);
  const seatOff = await seat(auto3.id, LOCK);
  check("switch off: an admin can still seat people", seatOff.status === 200 && (await roomOf(auto3.id)) === LOCK, seatOff);
  const bad = await call(admin, "POST", "/api/admin/rooms", { action: "settings", auto_assign: "maybe" });
  check("switch: only on or off accepted", bad.status === 400);
  const on = await call(admin, "POST", "/api/admin/rooms", { action: "settings", auto_assign: true });
  const auto4 = await makeUser(36);
  const { data: a4 } = await db.rpc("assign_user_to_cohort", { p_user_id: auto4.id, p_via: "auto" });
  check("switch on: auto-assign works again", on.status === 200 && a4?.ok === true, a4);
  if (a4?.created) testRooms.push(a4.cohort_id);

  // B6. Room size.
  const lockCount = await seatCount(LOCK);
  const tgtBefore = await seatCount(TGT);
  const toTen = await call(admin, "POST", "/api/admin/rooms", { action: "settings", capacity: lockCount });
  const ovTen = await call(admin, "GET", "/api/admin/rooms");
  check(`room size: lowered to ${lockCount}`, toTen.status === 200 && ovTen.json.capacity === lockCount, toTen);
  check(
    `room size: rooms over the new size keep everyone (${tgtBefore} and 12)`,
    tgtBefore > lockCount && (await seatCount(TGT)) === tgtBefore && (await seatCount(FULL)) === 12,
  );
  const blocked = await seat(lone.id, LOCK);
  check(`room size: a room at the new size (${lockCount}) takes nobody new`, blocked.status === 409 && /full/i.test(blocked.json.error ?? ""), blocked);
  const { data: a5 } = await db.rpc("assign_user_to_cohort", { p_user_id: lone.id, p_cohort_id: TGT, p_via: "admin" });
  check("room size: the database's own cap reads it too", a5?.ok === false && a5.reason === "room_full", a5);
  for (const v of [1, 51, "x", 3.5]) {
    const r = await call(admin, "POST", "/api/admin/rooms", { action: "settings", capacity: v });
    check(`room size: ${JSON.stringify(v)} refused`, r.status === 400, r);
  }
  const raised = await call(admin, "POST", "/api/admin/rooms", { action: "settings", capacity: 12 });
  const reseat = await seat(lone.id, LOCK);
  check("room size: raised back to 12, seats open again", raised.status === 200 && reseat.status === 200, reseat);

  // B7. The log: every action above, newest first, with who / what / which.
  const logRes = await call(admin, "GET", "/api/admin/action-log");
  const { data: logged } = await db
    .from("admin_actions")
    .select("id, actor_id, actor_name, action, target_user_id, cohort_id, cohort_name, target_user_name, details")
    .gte("created_at", startedAt)
    .order("id", { ascending: false });
  const kinds = new Set((logged ?? []).map((r) => r.action));
  for (const k of [
    "room_create", "member_add", "member_move", "member_remove", "room_rename", "room_lock", "room_unlock",
    "room_delete", "announcement_create", "announcement_unpin", "announcement_delete",
    "room_lead_set", "room_lead_clear", "cohort_zero_set", "cohort_zero_clear", "setting_change", "approve",
  ]) {
    check(`log: ${k} recorded`, kinds.has(k));
  }
  const { data: me } = await db.auth.admin.listUsers({ perPage: 1000 });
  const adminId = me.users.find((u) => u.email === creds.STAGING_ADMIN_EMAIL)?.id;
  check("log: every entry names the admin", (logged ?? []).every((r) => r.actor_id === adminId && !!r.actor_name));
  const delEntry = (logged ?? []).find((r) => r.action === "room_delete");
  check("log: room delete keeps the room's name and what happened", !!delEntry?.cohort_name?.includes("source") && (delEntry?.details as any)?.moved === 3, delEntry);
  const moveEntry = (logged ?? []).find((r) => r.action === "member_move" && r.target_user_id === leadA);
  check("log: a move names the member and the room", moveEntry?.cohort_id === LOCK && !!moveEntry?.target_user_name, moveEntry);
  check("log: refused actions aren't logged as done", !(logged ?? []).some((r) => r.action === "member_add" && r.target_user_id === lone.id && r.cohort_id === FULL));
  const ids = (logRes.json.entries ?? []).map((e: any) => e.id);
  check("log: admin panel lists newest first", logRes.status === 200 && ids.length > 0 && ids.every((x: number, i: number) => i === 0 || x < ids[i - 1]));
  const tamper = await db.from("admin_actions").update({ actor_name: "someone else" }).eq("id", ids[0]);
  const tamperDel = await db.from("admin_actions").delete().eq("id", ids[0]);
  check("log: append-only (no edits, no deletes, even server-side)", !!tamper.error && !!tamperDel.error, [tamper.error?.message, tamperDel.error?.message]);

  // 6. A non-admin calling every new route: all refused, nothing changes.
  const before = JSON.stringify(await snapshot([FULL, TGT, LOCK]));
  const anyUser = users[18].id;
  const attempts: [string, string, unknown?][] = [
    ["GET", "/api/admin/rooms"],
    ["GET", `/api/admin/rooms/${TGT}`],
    ["POST", "/api/admin/rooms", { action: "create", name: "hacked" }],
    ["POST", "/api/admin/rooms", { action: "rename", cohort_id: TGT, name: "hacked" }],
    ["POST", "/api/admin/rooms", { action: "set_status", cohort_id: TGT, status: "locked" }],
    ["POST", "/api/admin/rooms", { action: "seat", user_id: lone.id, cohort_id: LOCK }],
    ["POST", "/api/admin/rooms", { action: "remove", user_id: anyUser }],
    ["POST", "/api/admin/rooms", { action: "delete", cohort_id: TGT, confirm_name: "x", move_to: null }],
    ["POST", "/api/admin/rooms", { action: "decide_request", request_id: anyUser, approve: true }],
    ["GET", "/api/admin/announcements"],
    ["POST", "/api/admin/announcements", { action: "create", target: "app", body: "hacked" }],
    ["POST", "/api/admin/announcements", { action: "unpin", id: aApp.json.id }],
    ["POST", "/api/admin/announcements", { action: "pin", id: aRoom.json.id }],
    ["POST", "/api/admin/announcements", { action: "delete", id: aApp.json.id }],
    ["GET", "/api/admin/users?room=unassigned"],
    ["GET", `/api/admin/users?filter=pending`],
    ["POST", "/api/admin/rooms", { action: "set_lead", cohort_id: TGT, user_id: anyUser }],
    ["POST", "/api/admin/rooms", { action: "settings", capacity: 3 }],
    ["POST", "/api/admin/rooms", { action: "settings", auto_assign: false }],
    ["POST", "/api/admin/users/action", { action: "cohort_zero", ids: [anyUser], value: true }],
    ["POST", "/api/admin/users/action", { action: "approve", ids: [anyUser] }],
    ["GET", "/api/admin/action-log"],
  ];
  for (const [method, path, body] of attempts) {
    const asMember = await call(spectator, method, path, body);
    const anon = await call({}, method, path, body);
    const label = `${method} ${path.split("?")[0]}${body && (body as any).action ? ` ${(body as any).action}` : ""}`;
    check(`non-admin refused: ${label} (${asMember.status})`, asMember.status === 403 || asMember.status === 401, asMember);
    check(`signed out refused: ${label} (${anon.status})`, anon.status === 401, anon);
  }
  check("non-admin: nothing changed", JSON.stringify(await snapshot([FULL, TGT, LOCK])) === before);

  // ... and the database refuses them directly too (RLS / grants).
  const sc = spectatorSession.client;
  const ins = await sc.from("announcements").insert({ body: "hacked", target: "app" });
  check("RLS: member can't write announcements", !!ins.error, ins);
  const upd = await sc.from("announcements").update({ pinned: false }).eq("id", aApp.json.id).select("id");
  check("RLS: member can't unpin announcements", !!upd.error || (upd.data ?? []).length === 0, upd);
  const logRead = await sc.from("admin_actions").select("id").limit(1);
  check("RLS: member can't read the admin log", (logRead.data ?? []).length === 0, logRead);
  const logWrite = await sc.from("admin_actions").insert({ actor_name: "x", action: "approve" });
  check("RLS: member can't write the admin log", !!logWrite.error);
  const arc = await sc.from("cohorts_archive").select("id").eq("id", SRC);
  check("RLS: member can't read the archive", (arc.data ?? []).length === 0, arc);
  for (const [fn, args] of [
    ["delete_cohort_room", { p_cohort_id: TGT }],
    ["restore_cohort_room", { p_cohort_id: SRC }],
    ["remove_user_from_cohort", { p_user_id: anyUser, p_reason: "removed" }],
    ["assign_user_to_cohort", { p_user_id: lone.id, p_cohort_id: LOCK, p_via: "admin" }],
    ["set_room_lead", { p_cohort_id: TGT, p_user_id: anyUser }],
  ] as const) {
    const r = await sc.rpc(fn, args as any);
    check(`grants: member can't call ${fn}`, !!r.error, r.data);
  }
  check("non-admin: still nothing changed", JSON.stringify(await snapshot([FULL, TGT, LOCK])) === before);

  // Restore works (recoverable), then it's cleaned up below.
  const { data: rest } = await db.rpc("restore_cohort_room", { p_cohort_id: SRC });
  const { data: back } = await db.from("posts").select("archived_at").eq("id", post!.id).single();
  check("restore: room back, posts unarchived", rest?.ok === true && back?.archived_at === null, rest);
  testRooms.push(SRC);
}

async function snapshot(rooms: string[]) {
  const { data: r } = await db.from("cohorts").select("id, name, status").in("id", rooms).order("id");
  const { data: s } = await db.from("cohort_members").select("user_id, cohort_id").in("cohort_id", rooms).order("user_id");
  const { data: a } = await db.from("announcements").select("id, pinned").like("body", `%${PREFIX}%`).order("id");
  const { count } = await db.from("cohorts").select("id", { count: "exact", head: true });
  const { count: hacked } = await db.from("announcements").select("id", { count: "exact", head: true }).eq("body", "hacked");
  const { data: st } = await db.from("platform_settings").select("key, value").in("key", ["cohort_capacity", "cohort_auto_assign"]).order("key");
  const { data: z } = await db.from("profiles").select("id").eq("cohort_zero", true).order("id");
  const { data: leads } = await db.from("cohort_members").select("user_id").eq("is_lead", true).order("user_id");
  const { count: logCount } = await db.from("admin_actions").select("id", { count: "exact", head: true });
  return { r, s, a, count, hacked, st, z, leads, logCount };
}

async function cleanup() {
  await db.from("announcements").delete().like("body", `%${PREFIX}%`);
  if (made.length) {
    await db.from("posts").delete().in("author_id", made);
    await db.from("check_ins").delete().in("user_id", made);
    await db.from("notifications").delete().in("user_id", made);
  }
  // Rooms this run made, plus any room holding nobody but test accounts.
  const { data: seats } = await db.from("cohort_members").select("cohort_id, user_id");
  const onlyTest = new Set<string>();
  const byRoom = new Map<string, string[]>();
  for (const s of seats ?? []) byRoom.set(s.cohort_id, [...(byRoom.get(s.cohort_id) ?? []), s.user_id]);
  for (const [room, list] of byRoom) if (list.every((u) => made.includes(u))) onlyTest.add(room);
  const toDrop = [...new Set([...testRooms, ...onlyTest])];
  if (toDrop.length) await db.from("cohorts").delete().in("id", toDrop);
  await db.from("cohorts_archive").delete().like("name", `%${PREFIX}%`);
  // referred_by points between test accounts; clear it so the deletes go through.
  if (made.length) await db.from("profiles").update({ referred_by: null }).in("id", made);
  for (const id of made) {
    const { error } = await db.auth.admin.deleteUser(id);
    if (error) console.error(`CLEANUP: couldn't delete test account ${id}: ${error.message}`);
  }
  if (savedOpen.length) await db.from("cohorts").update({ status: "open" }).in("id", savedOpen);
  if (savedSettings) {
    for (const [key, value] of savedSettings) {
      if (value === null) await db.from("platform_settings").delete().eq("key", key);
      else await db.from("platform_settings").upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
    }
  }
  console.log(`cleaned up: ${made.length} accounts, ${toDrop.length} rooms; reopened ${savedOpen.length} rooms`);
}

(async () => {
  try {
    await main();
  } catch (e) {
    check("ran to the end", false, e instanceof Error ? e.stack : String(e));
  } finally {
    await cleanup().catch((e) => console.error("CLEANUP FAILED", e));
  }
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `${failed} OF ${results.length} FAILED` : `ALL ${results.length} PASSED`);
  process.exit(failed ? 1 : 0);
})();
