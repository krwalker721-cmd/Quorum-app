import type { SupabaseClient } from "@supabase/supabase-js";

// Pinned announcements from admins (039). Read with the member's own client,
// so RLS decides who sees what: "app" ones for every approved member, "all
// rooms" ones for anyone seated, "room" ones only inside that room.

export type PinnedAnnouncement = { id: string; body: string; target: string; created_at: string };

export async function loadPinned(
  supabase: SupabaseClient,
  where: { app: true } | { cohortId: string },
): Promise<PinnedAnnouncement[]> {
  try {
    let q = supabase
      .from("announcements")
      .select("id, body, target, created_at")
      .eq("pinned", true)
      .order("created_at", { ascending: false })
      .limit(5);
    q = "app" in where ? q.eq("target", "app") : q.or(`target.eq.all_rooms,and(target.eq.room,cohort_id.eq.${where.cohortId})`);
    const { data, error } = await q;
    if (error) {
      console.error("[announcements] read failed:", error.message);
      return [];
    }
    return (data ?? []) as PinnedAnnouncement[];
  } catch (e) {
    console.error("[announcements] read threw:", e);
    return [];
  }
}

export default function PinnedAnnouncements({
  items,
  variant,
}: {
  items: PinnedAnnouncement[];
  variant: "app" | "room";
}) {
  if (!items.length) return null;
  return (
    <div
      role="region"
      aria-label="announcements"
      className={variant === "app" ? "px-4 md:px-6 pt-3" : "mb-4"}
    >
      <div className="space-y-2">
        {items.map((a) => (
          <div
            key={a.id}
            className="flex gap-3 items-start px-4 py-3"
            style={{
              border: "1px solid rgba(245, 158, 11, 0.32)",
              background: "rgba(245, 158, 11, 0.05)",
              borderRadius: 6,
            }}
          >
            <span
              className="font-mono lowercase text-[0.6rem] tracking-wide shrink-0 pt-0.5"
              style={{ color: "#f59e0b" }}
            >
              {variant === "room" ? (a.target === "room" ? "pinned · this room" : "pinned · all rooms") : "pinned"}
            </span>
            <p className="text-[0.82rem] leading-relaxed whitespace-pre-wrap break-words min-w-0" style={{ color: "var(--text-secondary, #c9d1d9)" }}>
              {a.body}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}
