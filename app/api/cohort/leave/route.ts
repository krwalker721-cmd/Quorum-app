import { NextResponse } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { removeUserFromCohort } from "@/lib/cohorts";

// Leave your room. Used by the room's Leave button and by Settings. Leaving is
// recorded (profiles.cohort_opt_out), so the sign-in safety net doesn't seat
// them again; only an admin can. Members are in one room at most, so there's
// nothing to choose.
export async function POST() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const result = await removeUserFromCohort(createAdminClient(), user.id, "left");
  if (!result.ok) return NextResponse.json({ error: "Couldn't leave your room. Try again." }, { status: 500 });
  return NextResponse.json({ ok: true });
}
