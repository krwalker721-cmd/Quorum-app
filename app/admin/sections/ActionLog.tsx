"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../lib/api";
import { SectionShell } from "./Overview";
import { Btn, Card, ErrorLine } from "../ui";
import { NY_ZONE } from "@/lib/time/newYork";

// Every admin action on members, rooms, announcements, tags and settings
// (040, admin_actions), newest first. Append-only; nothing here edits it.

type Entry = {
  id: number;
  created_at: string;
  actor_name: string;
  action: string;
  target_user_id: string | null;
  target_user_name: string | null;
  cohort_id: string | null;
  cohort_name: string | null;
  details: Record<string, unknown>;
};

const LABEL: Record<string, string> = {
  approve: "approved",
  reject: "rejected",
  suspend: "suspended",
  unsuspend: "unsuspended",
  delete_user: "deleted account",
  change_tier: "changed tier",
  room_create: "created room",
  room_rename: "renamed room",
  room_lock: "locked room",
  room_unlock: "unlocked room",
  room_access: "changed room access",
  room_delete: "deleted room",
  member_add: "added to room",
  member_move: "moved to room",
  member_remove: "removed from room",
  join_request_approve: "approved join request",
  join_request_decline: "declined join request",
  room_lead_set: "made room lead",
  room_lead_clear: "removed room lead",
  announcement_create: "posted announcement",
  announcement_pin: "pinned announcement",
  announcement_unpin: "unpinned announcement",
  announcement_delete: "deleted announcement",
  cohort_zero_set: "tagged cohort zero",
  cohort_zero_clear: "removed cohort zero",
  setting_change: "changed setting",
};

const GROUPS: { label: string; actions: string[] | null }[] = [
  { label: "all", actions: null },
  { label: "members", actions: ["approve", "reject", "suspend", "unsuspend", "delete_user", "change_tier"] },
  { label: "seats", actions: ["member_add", "member_move", "member_remove", "join_request_approve", "join_request_decline"] },
  { label: "rooms", actions: ["room_create", "room_rename", "room_lock", "room_unlock", "room_access", "room_delete", "room_lead_set", "room_lead_clear"] },
  { label: "announcements", actions: ["announcement_create", "announcement_pin", "announcement_unpin", "announcement_delete"] },
  { label: "tags", actions: ["cohort_zero_set", "cohort_zero_clear"] },
  { label: "settings", actions: ["setting_change"] },
];

function detailLine(e: Entry): string | null {
  const d = e.details ?? {};
  const parts: string[] = [];
  if (typeof d.from === "string" || typeof d.to === "string") {
    parts.push(`${d.key ? `${d.key}: ` : ""}${d.from ?? "—"} → ${d.to ?? "—"}`);
  }
  if (d.tier) parts.push(`tier ${d.tier}`);
  if (d.target) parts.push(d.target === "app" ? "whole app" : d.target === "all_rooms" ? "all rooms" : "one room");
  if (typeof d.text === "string") parts.push(`“${d.text}”`);
  if (e.action === "room_delete") {
    parts.push(
      `${d.moved ?? 0} moved${d.moved_to_room ? ` to ${d.moved_to_room}` : ""}, ${d.unassigned ?? 0} unassigned, ${d.posts_archived ?? 0} posts archived`,
    );
  }
  if (d.not_seated) parts.push(`not seated: ${d.not_seated}`);
  return parts.length ? parts.join(" · ") : null;
}

export default function ActionLogSection() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [group, setGroup] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (before?: number) => {
    setLoading(true);
    const res = await adminFetch(`/api/admin/action-log${before ? `?before=${before}` : ""}`);
    const json = await res.json().catch(() => ({}));
    setLoading(false);
    if (!res.ok) return setErr(json.error ?? "couldn't load the log");
    setErr(null);
    setEntries((prev) => (before ? [...prev, ...(json.entries ?? [])] : json.entries ?? []));
    setNext(json.next_before ?? null);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const allowed = GROUPS[group].actions;
  const shown = allowed ? entries.filter((e) => allowed.includes(e.action)) : entries;

  return (
    <SectionShell title="admin log">
      <div className="flex flex-wrap items-center gap-1 mb-4">
        {GROUPS.map((g, i) => (
          <button
            key={g.label}
            onClick={() => setGroup(i)}
            className={`font-mono lowercase text-[0.65rem] px-2.5 py-1.5 border ${group === i ? "text-text-primary" : "text-text-muted"}`}
            style={{
              borderColor: group === i ? "#f59e0b" : "var(--border)",
              background: group === i ? "rgba(245, 158, 11, 0.08)" : "transparent",
            }}
          >
            {g.label}
          </button>
        ))}
        <Btn onClick={() => load()} disabled={loading} className="ml-2">
          refresh
        </Btn>
      </div>
      <ErrorLine>{err}</ErrorLine>

      <div className="border overflow-x-auto" style={{ borderColor: "var(--border)", background: "var(--card)" }}>
        <table className="w-full text-[0.78rem]">
          <thead>
            <tr className="font-mono lowercase text-[0.6rem] text-text-faint">
              <th className="text-left px-3 py-2">when (new york)</th>
              <th className="text-left px-3 py-2">admin</th>
              <th className="text-left px-3 py-2">did</th>
              <th className="text-left px-3 py-2">member</th>
              <th className="text-left px-3 py-2">room</th>
              <th className="text-left px-3 py-2">details</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-3 py-6 font-mono text-xs text-text-faint">
                  {loading ? "loading…" : "nothing logged yet"}
                </td>
              </tr>
            ) : (
              shown.map((e) => (
                <tr key={e.id} className="border-t align-top" style={{ borderColor: "var(--border)" }}>
                  <td className="px-3 py-2 font-mono text-[0.65rem] text-text-faint whitespace-nowrap">
                    {new Date(e.created_at).toLocaleString("en-US", { timeZone: NY_ZONE, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                  </td>
                  <td className="px-3 py-2 text-text-secondary whitespace-nowrap">{e.actor_name}</td>
                  <td className="px-3 py-2 font-mono text-[0.7rem] text-text-primary whitespace-nowrap">{LABEL[e.action] ?? e.action}</td>
                  <td className="px-3 py-2 text-text-secondary">{e.target_user_name ?? (e.target_user_id ? e.target_user_id.slice(0, 8) : "—")}</td>
                  <td className="px-3 py-2 text-text-secondary">{e.cohort_name ?? "—"}</td>
                  <td className="px-3 py-2 text-[0.72rem] text-text-muted break-words" style={{ maxWidth: "36ch" }}>
                    {detailLine(e) ?? "—"}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {next && (
        <Card className="!p-0 mt-3 inline-block">
          <Btn onClick={() => load(next)} disabled={loading}>
            older
          </Btn>
        </Card>
      )}
    </SectionShell>
  );
}
