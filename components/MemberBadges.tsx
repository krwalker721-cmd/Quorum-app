import ui from "@/components/ui/sleek.module.css";

// Small badges an admin sets (040): Cohort Zero (a founding member) and Room
// lead (one per room). Read-only everywhere members see them.

const COHORT_ZERO: React.CSSProperties = {
  color: "#f59e0b",
  borderColor: "rgba(245, 158, 11, 0.4)",
  background: "rgba(245, 158, 11, 0.08)",
};
const ROOM_LEAD: React.CSSProperties = {
  color: "#79c0ff",
  borderColor: "rgba(88, 166, 255, 0.35)",
  background: "rgba(88, 166, 255, 0.08)",
};

export function CohortZeroBadge() {
  return (
    <span className={ui.chip} style={COHORT_ZERO} title="One of Quorum's founding members">
      Cohort Zero
    </span>
  );
}

export function RoomLeadBadge({ compact = false }: { compact?: boolean }) {
  if (compact) {
    return (
      <span
        title="Room lead"
        className="font-mono uppercase shrink-0"
        style={{ ...ROOM_LEAD, fontSize: 9, letterSpacing: "0.06em", padding: "0 4px", border: `1px solid ${ROOM_LEAD.borderColor}`, borderRadius: 4, lineHeight: "14px" }}
      >
        lead
      </span>
    );
  }
  return (
    <span className={ui.chip} style={ROOM_LEAD}>
      Room lead
    </span>
  );
}
