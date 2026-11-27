"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../lib/api";
import { SectionShell } from "./Overview";
import { Btn, Card, ErrorLine, Kicker, send } from "../ui";
import { askConfirm } from "../dialog";
import { NY_ZONE } from "@/lib/time/newYork";

// Pinned announcements (039). The whole app sees "app" ones as a banner; every
// seated member sees "all rooms" ones at the top of their room; "room" ones
// show only in that room.

type Target = "app" | "all_rooms" | "room";
type Ann = { id: string; body: string; target: Target; cohort_id: string | null; room_name: string | null; pinned: boolean; created_at: string };
type Room = { id: string; name: string; room_number: number };

const TARGET_LABEL: Record<Target, string> = { app: "whole app", all_rooms: "all rooms", room: "one room" };

export default function AnnouncementsSection() {
  const [list, setList] = useState<Ann[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [body, setBody] = useState("");
  const [target, setTarget] = useState<Target>("app");
  const [roomId, setRoomId] = useState("");

  const load = useCallback(async () => {
    const res = await adminFetch("/api/admin/announcements");
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return setErr(json.error ?? "couldn't load announcements");
    setList(json.announcements ?? []);
    setRooms(json.rooms ?? []);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function act(payload: Record<string, unknown>) {
    setBusy(true);
    setErr(null);
    const r = await send("/api/admin/announcements", payload);
    setBusy(false);
    if (!r.ok) setErr(r.error ?? "that didn't work");
    await load();
    return r.ok;
  }

  async function post() {
    if (await act({ action: "create", body, target, cohort_id: target === "room" ? roomId : null })) setBody("");
  }

  const canPost = body.trim().length > 0 && (target !== "room" || !!roomId);

  return (
    <SectionShell title="announcements">
      <Card className="max-w-2xl">
        <Kicker>new pinned announcement</Kicker>
        <textarea rows={3} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} placeholder="what should people see?" />
        <div className="flex flex-wrap items-center gap-2 mt-3" role="radiogroup" aria-label="who sees it">
          {(Object.keys(TARGET_LABEL) as Target[]).map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={target === t}
              onClick={() => setTarget(t)}
              className={`font-mono lowercase text-[0.65rem] px-2.5 py-1.5 border ${target === t ? "text-text-primary" : "text-text-muted"}`}
              style={{
                borderColor: target === t ? "#f59e0b" : "var(--border)",
                background: target === t ? "rgba(245, 158, 11, 0.08)" : "transparent",
              }}
            >
              {TARGET_LABEL[t]}
            </button>
          ))}
          {target === "room" && (
            <select value={roomId} onChange={(e) => setRoomId(e.target.value)} className="font-mono text-[0.65rem]" style={{ width: "auto", padding: "5px 8px" }}>
              <option value="">pick a room…</option>
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <p className="font-mono text-[0.6rem] text-text-faint mt-2">
          {target === "app"
            ? "a banner across the app for every approved member"
            : target === "all_rooms"
              ? "pinned at the top of every room"
              : "pinned at the top of that room only"}
        </p>
        <div className="mt-3">
          <Btn variant="primary" disabled={busy || !canPost} onClick={post}>
            pin it
          </Btn>
        </div>
        <ErrorLine>{err}</ErrorLine>
      </Card>

      <div className="mt-6 max-w-2xl">
        <Kicker>all announcements · newest first</Kicker>
        {list.length === 0 ? (
          <p className="font-mono text-xs text-text-faint">none yet</p>
        ) : (
          <div className="space-y-2">
            {list.map((a) => (
              <Card key={a.id} className="!p-3">
                <p className="text-text-secondary text-sm whitespace-pre-wrap break-words" style={{ opacity: a.pinned ? 1 : 0.55 }}>
                  {a.body}
                </p>
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  <span className="font-mono text-[0.6rem] text-text-faint">
                    {a.target === "room" ? a.room_name ?? "a room" : TARGET_LABEL[a.target]} · {a.pinned ? "pinned" : "unpinned"} ·{" "}
                    {new Date(a.created_at).toLocaleDateString("en-US", { timeZone: NY_ZONE, month: "short", day: "numeric", year: "numeric" })}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => act({ action: a.pinned ? "unpin" : "pin", id: a.id })}
                    className="font-mono lowercase text-[0.6rem] px-1.5 text-text-muted hover:text-text-primary"
                  >
                    {a.pinned ? "unpin" : "pin"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      if (await askConfirm("delete this announcement? it can't be brought back.", { ok: "delete", danger: true })) {
                        await act({ action: "delete", id: a.id });
                      }
                    }}
                    className="font-mono lowercase text-[0.6rem] px-1.5 text-text-muted hover:text-red-400"
                  >
                    delete
                  </button>
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>
    </SectionShell>
  );
}
