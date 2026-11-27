/* eslint-disable no-console */
// App-side checks for rooms (migration 038) that the SQL tests can't reach.
//
//   node scripts/test-cohort-app.cjs            offline: a failed read leaves the member unassigned and logs it
//   node scripts/test-cohort-app.cjs staging    also: two approveUser() calls at once on STAGING run the
//                                               trial setup once. Makes one throwaway account, deletes it.
//
// Reads STAGING settings from .env.staging.local only, and refuses to run if
// they point at the production project in .env.local.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..");
const results: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => results.push({ name, ok, detail: ok ? undefined : detail });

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

async function offline() {
  const { assignUserToCohort } = await import("../lib/cohorts");
  const logged: unknown[][] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => logged.push(args);
  try {
    const failing: any = { rpc: async () => ({ data: null, error: { message: "count failed: connection reset" } }) };
    const r1 = await assignUserToCohort(failing, "00000000-0000-0000-0000-000000000001");
    check("failed read: not seated", r1.ok === false && r1.reason === "error", JSON.stringify(r1));
    check("failed read: error logged", logged.some((a) => String(a[0]).includes("left unassigned")), JSON.stringify(logged));

    const throwing: any = { rpc: async () => { throw new Error("network down"); } };
    const r2 = await assignUserToCohort(throwing, "00000000-0000-0000-0000-000000000001");
    check("thrown error: not seated, no crash", r2.ok === false && r2.reason === "error", JSON.stringify(r2));

    const garbage: any = { rpc: async () => ({ data: { ok: true }, error: null }) };
    const r3 = await assignUserToCohort(garbage, "00000000-0000-0000-0000-000000000001");
    check("answer without a room: treated as a failure, not a seat", r3.ok === false, JSON.stringify(r3));
  } finally {
    console.error = realError;
  }
}

async function staging() {
  const env = envFile(".env.staging.local");
  const prodRef = ref(envFile(".env.local").NEXT_PUBLIC_SUPABASE_URL);
  const stagingRef = ref(env.NEXT_PUBLIC_SUPABASE_URL);
  if (!stagingRef || !env.SUPABASE_SERVICE_ROLE_KEY) throw new Error("staging settings missing in .env.staging.local");
  if (stagingRef === prodRef) throw new Error(`REFUSING: .env.staging.local points at production (${prodRef})`);
  process.env.NEXT_PUBLIC_SUPABASE_URL = `https://${stagingRef}.supabase.co`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = env.SUPABASE_SERVICE_ROLE_KEY;
  // lib/stripe.ts builds its client on import. Approval never calls Stripe
  // (the trial is a Supabase row), so a placeholder that can't reach any
  // account is enough to load the module.
  process.env.STRIPE_SECRET_KEY ||= "sk_test_placeholder_never_sent";
  console.log(`staging checks against project ${stagingRef}`);

  const { createAdminClient } = await import("../lib/supabase/server");
  const { approveUser } = await import("../lib/admin/approve");
  const db = createAdminClient();

  const email = `double-approve-${Date.now()}@cohort.test`;
  const { data: created, error } = await db.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { full_name: "Double Approve Test" },
  });
  if (error || !created.user) throw new Error(`couldn't create the test account: ${error?.message}`);
  const id = created.user.id;
  try {
    const [a, b] = await Promise.all([approveUser(db, id, { notify: false }), approveUser(db, id, { notify: false })]);
    const approved = [a, b].filter((o) => o.result === "approved").length;
    const skipped = [a, b].filter((o) => o.result === "skipped").length;
    check("double approval: exactly one approves (and runs the trial setup)", approved === 1, JSON.stringify([a, b]));
    check("double approval: the other is skipped", skipped === 1, JSON.stringify([a, b]));
    const { count } = await db.from("cohort_members").select("user_id", { count: "exact", head: true }).eq("user_id", id);
    check("double approval: seated once", count === 1, `seats: ${count}`);
    const third = await approveUser(db, id, { notify: false });
    check("approving again later: skipped", third.result === "skipped", JSON.stringify(third));
  } finally {
    // Their seat, trial and profile go with the account (on delete cascade).
    const { data: seat } = await db.from("cohort_members").select("cohort_id").eq("user_id", id).maybeSingle();
    await db.auth.admin.deleteUser(id);
    if (seat?.cohort_id) {
      // A room this test opened (nobody else in it) goes too.
      const { count } = await db.from("cohort_members").select("user_id", { count: "exact", head: true }).eq("cohort_id", seat.cohort_id);
      if (count === 0) {
        const { data: room } = await db.from("cohorts").select("name, created_at").eq("id", seat.cohort_id).maybeSingle();
        if (room && Date.now() - new Date(room.created_at + "Z").getTime() < 10 * 60 * 1000) {
          await db.from("cohorts").delete().eq("id", seat.cohort_id);
          console.log(`removed the room this test opened (${room.name})`);
        }
      }
    }
  }
}

(async () => {
  await offline();
  if (process.argv[2] === "staging") await staging();
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `${failed} OF ${results.length} FAILED` : `ALL ${results.length} PASSED`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
