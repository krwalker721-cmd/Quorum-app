"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../lib/api";
import { SectionShell } from "./Overview";
import { Btn, Card, ErrorLine, Kicker, send } from "../ui";
import { askChoice, askConfirm, askText } from "../dialog";

// Rooms: who's in which room, who's waiting, and the join requests. Seats are
// handed out by assign_user_to_cohort on the server, so the cap holds here too.

type Person = { id: string; full_name: string | null; username: string | null; email: string | null };
type Room = {
  id: string;
  name: string;
  room_number: number;
  status: "open" | "invite_only" | "locked";
  description: string | null;
  members: (Person & { joined_at: string })[];
};
type Unassigned = Person & { opted_out: boolean; opt_out_reason: string | null };
type Request = {
  id: string;
  cohort_id: string;
  user_id: string;
  created_at: string;
  room_name: string;
  current_room: string | null;
  person: Person | null;
};
type Data = { capacity: number; rooms: Room[]; unassigned: Unassigned[]; requests: Request[] };

const STATUS_LABEL: Record<Room["status"], string> = { open: "open", invite_only: "invite only", locked: "locked" };
const STATUS_COLOR: Record<Room["status"], string> = { open: "#22c55e", invite_only: "#58a6ff", locked: "#f59e0b" };

function who(p: Person | null | undefined) {
  if (!p) return "unknown member";
  return p.full_name?.trim() || (p.username ? `@${p.username}` : p.email) || p.id.slice(0, 8);
}

export default function RoomsSection() {
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await adminFetch("/api/admin/rooms");
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setErr(json.error ?? "couldn't load rooms");
      return;
    }
    setErr(null);
    setData(json as Data);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function act(body: Record<string, unknown>) {
    setBusy(true);
    setErr(null);
    const r = await send("/api/admin/rooms", body);
    setBusy(false);
    if (!r.ok) setErr(r.error ?? "that didn't work");
    await load();
    return r.ok;
  }

  async function pickRoom(message: string, exclude?: string | null) {
    if (!data) return null;
    const choices = data.rooms
      .filter((r) => r.id !== exclude)
      .map((r) => ({
        value: r.id,
        label: `${r.name} · ${r.members.length}/${data.capacity}`,
        variant: "ghost" as const,
      }));
    if (choices.length === 0) {
      setErr("there's no other room to choose. create one first.");
      return null;
    }
    return askChoice(message, choices);
  }

  async function createRoom() {
    const status = await askChoice("new room: who can get in?", [
      { value: "open", label: "open (auto-fill)", variant: "primary" },
      { value: "invite_only", label: "invite only", variant: "ghost" },
      { value: "locked", label: "locked", variant: "ghost" },
    ]);
    if (!status) return;
    const name = await askText("name it, or leave blank for the next \"Room N\"", { ok: "create", placeholder: "Room N" });
    if (name === null) return;
    await act({ action: "create", status, name });
  }

  async function rename(room: Room) {
    const name = await askText(`rename ${room.name}`, { ok: "rename", placeholder: room.name });
    if (!name?.trim()) return;
    await act({ action: "rename", cohort_id: room.id, name });
  }

  async function setStatus(room: Room) {
    const status = await askChoice(`${room.name}: who can get in?`, [
      { value: "open", label: "open: auto-assign fills it", variant: room.status === "open" ? "primary" : "ghost" },
      { value: "invite_only", label: "invite only: invites, requests, admins", variant: room.status === "invite_only" ? "primary" : "ghost" },
      { value: "locked", label: "locked: admins only", variant: room.status === "locked" ? "primary" : "ghost" },
    ]);
    if (!status || status === room.status) return;
    await act({ action: "set_status", cohort_id: room.id, status });
  }

  async function remove(room: Room, p: Person) {
    if (!(await askConfirm(`remove ${who(p)} from ${room.name}? they become unassigned and won't be placed again automatically.`, { ok: "remove", danger: true }))) return;
    await act({ action: "remove", user_id: p.id });
  }

  async function move(room: Room, p: Person) {
    const to = await pickRoom(`move ${who(p)} from ${room.name} to…`, room.id);
    if (!to) return;
    await act({ action: "seat", user_id: p.id, cohort_id: to });
  }

  async function seat(p: Unassigned) {
    const to = await pickRoom(`seat ${who(p)} in…`);
    if (!to) return;
    await act({ action: "seat", user_id: p.id, cohort_id: to });
  }

  return (
    <SectionShell title="rooms">
      <div className="flex flex-wrap items-center gap-3 mb-5">
        <Btn variant="primary" onClick={createRoom} disabled={busy}>
          + new room
        </Btn>
        <Btn onClick={load} disabled={busy}>
          refresh
        </Btn>
        {data && (
          <p className="font-mono text-[0.7rem] text-text-faint">
            {data.rooms.length} rooms · cap {data.capacity} · {data.unassigned.length} unassigned ·{" "}
            {data.requests.length} pending requests
          </p>
        )}
      </div>
      <ErrorLine>{err}</ErrorLine>

      {data && (
        <div className="space-y-6 mt-4">
          {/* Join requests */}
          <div>
            <Kicker>join requests</Kicker>
            {data.requests.length === 0 ? (
              <p className="font-mono text-xs text-text-faint">no pending requests</p>
            ) : (
              <div className="space-y-2">
                {data.requests.map((r) => (
                  <Card key={r.id} className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-text-secondary text-sm">
                        {who(r.person)} → <span className="text-text-primary">{r.room_name}</span>
                      </p>
                      <p className="font-mono text-[0.6rem] text-text-faint">
                        {r.current_room
                          ? `currently in ${data.rooms.find((x) => x.id === r.current_room)?.name ?? "another room"}; approving moves them`
                          : "not in a room"}{" "}
                        · asked {r.created_at.slice(0, 10)}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <Btn variant="primary" disabled={busy} onClick={() => act({ action: "decide_request", request_id: r.id, approve: true })}>
                        approve
                      </Btn>
                      <Btn variant="danger" disabled={busy} onClick={() => act({ action: "decide_request", request_id: r.id, approve: false })}>
                        decline
                      </Btn>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </div>

          {/* Unassigned */}
          <div>
            <Kicker>unassigned approved members</Kicker>
            {data.unassigned.length === 0 ? (
              <p className="font-mono text-xs text-text-faint">everyone approved has a room</p>
            ) : (
              <div className="space-y-2">
                {data.unassigned.map((p) => (
                  <Card key={p.id} className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-text-secondary text-sm">{who(p)}</p>
                      <p className="font-mono text-[0.6rem] text-text-faint">
                        {p.opted_out
                          ? p.opt_out_reason === "removed"
                            ? "removed by an admin; won't be placed automatically"
                            : "left their room; won't be placed automatically"
                          : "waiting for a seat (placed on their next visit)"}
                      </p>
                    </div>
                    <Btn disabled={busy} onClick={() => seat(p)}>
                      seat in a room…
                    </Btn>
                  </Card>
                ))}
              </div>
            )}
          </div>

          {/* Rooms */}
          <div>
            <Kicker>rooms</Kicker>
            {data.rooms.length === 0 ? (
              <p className="font-mono text-xs text-text-faint">
                no rooms yet. the first approved member opens Room 1.
              </p>
            ) : (
              <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))" }}>
                {data.rooms.map((room) => (
                  <Card key={room.id}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-text-primary text-sm" style={{ fontWeight: 600 }}>
                          {room.name}
                        </p>
                        <p className="font-mono text-[0.6rem] text-text-faint">
                          #{room.room_number} · {room.members.length}/{data.capacity}
                        </p>
                      </div>
                      <span
                        className="font-mono text-[0.6rem] lowercase px-1.5 py-0.5 whitespace-nowrap"
                        style={{
                          color: STATUS_COLOR[room.status],
                          border: `1px solid ${STATUS_COLOR[room.status]}55`,
                          background: `${STATUS_COLOR[room.status]}14`,
                        }}
                      >
                        {STATUS_LABEL[room.status]}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2 mt-3">
                      <Btn disabled={busy} onClick={() => rename(room)}>
                        rename
                      </Btn>
                      <Btn disabled={busy} onClick={() => setStatus(room)}>
                        access…
                      </Btn>
                      <a
                        href={`/cohort/${room.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono lowercase text-[0.7rem] px-3 py-2 text-text-secondary hover:brightness-125"
                        style={{ border: "1px solid var(--border)", borderRadius: 5 }}
                      >
                        open room ↗
                      </a>
                    </div>
                    <div className="mt-3 space-y-1">
                      {room.members.length === 0 && (
                        <p className="font-mono text-[0.65rem] text-text-faint">empty</p>
                      )}
                      {room.members.map((m) => (
                        <div key={m.id} className="flex items-center justify-between gap-2 border-t pt-1" style={{ borderColor: "var(--border)" }}>
                          <p className="text-text-secondary text-[0.78rem] truncate">{who(m)}</p>
                          <div className="flex gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => move(room, m)}
                              className="font-mono lowercase text-[0.6rem] px-1.5 text-text-faint hover:text-text-secondary"
                            >
                              move
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => remove(room, m)}
                              className="font-mono lowercase text-[0.6rem] px-1.5 text-text-faint hover:text-red-400"
                            >
                              remove
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </SectionShell>
  );
}
