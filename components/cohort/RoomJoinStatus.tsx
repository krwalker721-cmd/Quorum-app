import LogoMark from "@/components/LogoMark";
import { REFUSAL_COPY } from "@/lib/cohorts";

// What a join link or invite shows when it didn't seat the member.
export default function RoomJoinStatus({ reason }: { reason: string }) {
  const copy = REFUSAL_COPY[reason] ?? REFUSAL_COPY.error;
  const pending = reason === "not_approved";
  return (
    <main className="min-h-screen flex items-center justify-center px-6">
      <div className="max-w-sm text-center">
        <div className="flex justify-center mb-6">
          <LogoMark size={44} />
        </div>
        <h1 className="text-text-primary" style={{ fontSize: 17, fontWeight: 600 }}>
          {copy.title}
        </h1>
        <p className="text-text-muted text-sm mt-3" style={{ lineHeight: 1.6 }}>
          {copy.body}
        </p>
        <a
          href={pending ? "/pending" : "/cohort"}
          className="text-amber text-xs hover:underline inline-block mt-6"
        >
          {pending ? "Back" : "Go to your room"}
        </a>
      </div>
    </main>
  );
}
