import { redirect } from "next/navigation";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import TopBar from "@/components/TopBar";
import NoGrid from "@/components/ui/NoGrid";
import CohortNav from "@/components/cohort/CohortNav";
import NoCohortEmptyState from "@/components/cohort/NoCohortEmptyState";
import CohortSelectionScreen, {
  type CohortSummary,
} from "@/components/cohort/CohortSelectionScreen";

export const dynamic = "force-dynamic";

export default async function CohortPage(
  props: {
    searchParams: Promise<{ error?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: profile } = await supabase
    .from("profiles")
    .select("tier, is_admin, cohort_opt_out")
    .eq("id", user.id)
    .single();
  const isAdmin = profile?.is_admin === true;

  // Members hold one seat at most: go straight to it.
  if (!isAdmin) {
    const { data: membership } = await supabase
      .from("cohort_members")
      .select("cohort_id")
      .eq("user_id", user.id)
      .maybeSingle();
    if (membership?.cohort_id) redirect(`/cohort/${membership.cohort_id}`);
  }

  // Admins hold no seat but can open every room. Checked above, so the
  // service role is safe to use for the listing.
  const db = isAdmin ? createAdminClient() : supabase;
  const { data: allRooms } = isAdmin
    ? await db.from("cohorts").select("id").order("room_number", { ascending: true })
    : { data: [] as { id: string }[] };
  const cohortIds = (allRooms ?? []).map((r: any) => r.id as string);

  // Not in a room (or an admin with no rooms yet): full-screen empty state.
  if (cohortIds.length === 0) {
    return (
      <>
        <NoGrid />
        <TopBar
          sleek
          title="cohort"
          tier={(profile?.tier ?? "free").toUpperCase()}
          userId={user.id}
        />
        <NoCohortEmptyState optedOut={profile?.cohort_opt_out === true} isAdmin={isAdmin} />
      </>
    );
  }

  // Admin: every room, as a selection screen.
  const { data: cohortRows } = await db
    .from("cohorts")
    .select("id, name")
    .in("id", cohortIds);

  const { data: memberRows } = await db
    .from("cohort_members")
    .select("cohort_id, user_id")
    .in("cohort_id", cohortIds);

  const memberIds = Array.from(
    new Set((memberRows ?? []).map((m: any) => m.user_id).filter(Boolean)),
  ) as string[];

  const { data: profiles } = memberIds.length
    ? await db
        .from("profiles")
        .select("id, full_name, stage, username")
        .in("id", memberIds)
    : { data: [] as any[] };
  const profMap = new Map((profiles ?? []).map((p: any) => [p.id, p]));

  // Last activity per cohort = most recent cohort post.
  const { data: lastPosts } = await db
    .from("posts")
    .select("cohort_id, created_at")
    .eq("post_type", "cohort")
    .in("cohort_id", cohortIds)
    .order("created_at", { ascending: false });

  const lastActivity = new Map<string, string>();
  for (const p of lastPosts ?? []) {
    if (p.cohort_id && !lastActivity.has(p.cohort_id)) {
      lastActivity.set(p.cohort_id, p.created_at);
    }
  }

  const cohorts: CohortSummary[] = (cohortRows ?? []).map((c: any) => {
    const mems = (memberRows ?? []).filter((m: any) => m.cohort_id === c.id);
    const members = mems
      .map((m: any) => profMap.get(m.user_id))
      .filter(Boolean) as CohortSummary["members"];
    return {
      id: c.id,
      name: c.name,
      memberCount: mems.length,
      members: members.slice(0, 4),
      lastActivity: lastActivity.get(c.id) ?? null,
    };
  });

  return (
    <>
      <NoGrid />
      <TopBar
        sleek
        title="cohort"
        tier={(profile?.tier ?? "free").toUpperCase()}
        userId={user.id}
      />
      <CohortNav />
      <CohortSelectionScreen
        cohorts={cohorts}
        currentUserId={user.id}
        error={searchParams?.error ?? null}
      />
    </>
  );
}
