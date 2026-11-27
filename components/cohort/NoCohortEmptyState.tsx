import Link from "next/link";
import ui from "@/components/ui/sleek.module.css";

export default function NoCohortEmptyState({
  optedOut = false,
  isAdmin = false,
}: {
  optedOut?: boolean;
  isAdmin?: boolean;
}) {
  const title = isAdmin ? "No rooms yet." : "You're not in a room yet.";
  const body = isAdmin
    ? "Rooms are created as members are approved, or from the admin console."
    : optedOut
      ? "You left your room, so you won't be placed in a new one automatically. An admin can seat you again."
      : "Every founder on Quorum is placed in a room of 12. Yours is being set up.";
  return (
    <div className={`flex items-center justify-center px-6 app-pane-min ${ui.pageGlow}`}>
      <div className="max-w-lg text-center">
        <h1
          className={`${ui.titleGradient} ${ui.balance}`}
          style={{ fontSize: 36, fontWeight: 600, letterSpacing: "-0.03em", lineHeight: 1.15 }}
        >
          {title}
        </h1>
        <p className="text-text-secondary mt-4 leading-relaxed" style={{ fontSize: 14.5 }}>
          {body}
        </p>
        {!isAdmin && (
          <Link
            href="/cohort/browse"
            className={ui.primaryBtn}
            style={{ display: "inline-block", marginTop: 32, fontSize: 13, padding: "11px 20px" }}
          >
            Browse rooms →
          </Link>
        )}
      </div>
    </div>
  );
}
