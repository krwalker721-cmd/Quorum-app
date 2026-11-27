import { redirect } from "next/navigation";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { assignUserToCohort } from "@/lib/cohorts";
import RoomJoinStatus from "@/components/cohort/RoomJoinStatus";

export const dynamic = "force-dynamic";

// Redeem a room invite. Redemption happens only here, on the server, through
// assign_user_to_cohort: it checks the invite (right room, unused or already
// theirs, not expired), the member (approved, eligible, not seated elsewhere,
// didn't leave), the room (not locked) and the cap, then marks the invite used,
// all under one lock.
export default async function InviteRedeemPage(props: { params: Promise<{ token: string }> }) {
  const params = await props.params;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=/invite/${params.token}`);

  const admin = createAdminClient();
  const { data: invite } = await admin
    .from("cohort_invites")
    .select("cohort_id")
    .eq("token", params.token)
    .maybeSingle();
  if (!invite?.cohort_id) return <RoomJoinStatus reason="invalid_invite" />;

  const { data: profile } = await admin.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
  if (profile?.is_admin) redirect(`/cohort/${invite.cohort_id}`);

  const seat = await assignUserToCohort(admin, user.id, {
    cohortId: invite.cohort_id,
    via: "invite",
    inviteToken: params.token,
  });
  if (seat.ok) redirect(`/cohort/${seat.cohortId}`);
  return <RoomJoinStatus reason={seat.reason} />;
}
