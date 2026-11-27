import { redirect } from "next/navigation";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { assignUserToCohort } from "@/lib/cohorts";
import RoomJoinStatus from "@/components/cohort/RoomJoinStatus";

export const dynamic = "force-dynamic";

// A room's join link. Seats the visitor only if the room is open and has a
// free seat, and only for an approved, eligible member who isn't already in a
// room and didn't leave one. Every rule lives in assign_user_to_cohort; this
// page shows the answer. Invite-only rooms take invites (/invite/<token>).
export default async function JoinCohortPage(props: { params: Promise<{ cohort_id: string }> }) {
  const params = await props.params;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=/join/cohort/${params.cohort_id}`);

  // Not a uuid: no such room, and no point asking the database.
  if (!/^[0-9a-f-]{36}$/i.test(params.cohort_id)) return <RoomJoinStatus reason="no_room" />;

  const admin = createAdminClient();
  const { data: profile } = await admin.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
  // Admins don't take seats; they can read the room instead.
  if (profile?.is_admin) redirect(`/cohort/${params.cohort_id}`);

  const seat = await assignUserToCohort(admin, user.id, { cohortId: params.cohort_id, via: "join_link" });
  if (seat.ok) redirect(`/cohort/${seat.cohortId}`);
  return <RoomJoinStatus reason={seat.reason} />;
}
