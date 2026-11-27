"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adminFetch } from "../lib/api";
import { SectionShell } from "./Overview";
import { Btn, Card, ErrorLine, Kicker, send } from "../ui";
import { askChoice, askConfirm, askText, tell } from "../dialog";
import { NY_ZONE } from "@/lib/time/newYork";

// Rooms: a table of every room, and a page per room. Seats are handed out by
// assign_user_to_cohort on the server (038), so the cap holds here too; the
// buttons below only ask, the server decides.

type Status = "open" | "invite_only" | "locked";
type Person = { id: string; full_name: string | null; username: string | null; email: string | null };
type RoomRow = {
  id: string;
  name: string;
  room_number: number;
  status: Status;
  created_at: string;
  checked_in_week: number;
  members: (Person & { joined_at: string })[];
};
type Request = {
  id: string;
  cohort_id: string;
  user_id: string;
  created_at: string;
  room_name: string;
  current_room: string | null;
  person: Person | null;
};
type Overview = { capacity: number; auto_assign: boolean; rooms: RoomRow[]; unassigned: unknown[]; requests: Request[] };

const STATUS_LABEL: Record<Status, string> = { open: "open", invite_only: "invite only", locked: "locked" };
const STATUS_COLOR: Record<Status, string> = { open: "#22c55e", invite_only: "#58a6ff", locked: "#f59e0b" };

function who(p: Partial<Person> | null | undefined) {
  if (!p) return "unknown member";
  return p.full_name?.trim() || (p.username ? `@${p.username}` : p.email) || (p.id ?? "").slice(0, 8);
}

function day(iso: string | null | undefined) {
  if (!iso) return "—";
  const d = new Date(/Z$|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`);
  return d.toLocaleDateString("en-US", { timeZone: NY_ZONE, month: "short", day: "numeric", year: "numeric" });
}

function stamp(iso: string | null | undefined) {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-US", {
    timeZone: NY_ZONE,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function StatusChip({ status }: { status: Status }) {
  const c = STATUS_COLOR[status];
  return (
    <span
      className="font-mono text-[0.6rem] lowercase px-1.5 py-0.5 whitespace-nowrap"
      style={{ color: c, border: `1px solid ${c}55`, background: `${c}14` }}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

const TH = "text-left px-3 py-2 font-mono lowercase text-[0.6rem] text-text-faint whitespace-nowrap";
const TD = "px-3 py-2";

export default function RoomsSection({ onOpenUnassigned }: { onOpenUnassigned?: () => void }) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (openId) return <RoomDetail id={openId} onBack={() => setOpenId(null)} onDeleted={() => setOpenId(null)} />;
  return <RoomsOverview onOpen={setOpenId} onOpenUnassigned={onOpenUnassigned} />;
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

type SortKey = "name" | "members" | "checkins";

function RoomsOverview({ onOpen, onOpenUnassigned }: { onOpen: (id: string) => void; onOpenUnassigned?: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "name", dir: 1 });

  const load = useCallback(async () => {
    const res = await adminFetch("/api/admin/rooms");
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return setErr(json.error ?? "couldn't load rooms");
    setErr(null);
    setData(json as Overview);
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

  async function createRoom() {
    const status = await askChoice("new room: who can get in?", [
      { value: "open", label: "open (auto-fill)", variant: "primary" },
      { value: "invite_only", label: "invite only", variant: "ghost" },
      { value: "locked", label: "locked", variant: "ghost" },
    ]);
    if (!status) return;
    const name = await askText('name it, or leave blank for the next "Room N"', { ok: "create", placeholder: "Room N" });
    if (name === null) return;
    await act({ action: "create", status, name });
  }

  const rows = useMemo(() => {
    const list = [...(data?.rooms ?? [])];
    const val = (r: RoomRow) =>
      sort.key === "members" ? r.members.length : sort.key === "checkins" ? r.checked_in_week : r.name.toLowerCase();
    list.sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      const c =
        typeof va === "number" && typeof vb === "number"
          ? va - vb
          : String(va).localeCompare(String(vb), undefined, { numeric: true });
      return (c || a.room_number - b.room_number) * sort.dir;
    });
    return list;
  }, [data, sort]);

  function SortTh({ k, children }: { k: SortKey; children: React.ReactNode }) {
    const on = sort.key === k;
    return (
      <th className={TH}>
        <button
          type="button"
          onClick={() => setSort((s) => ({ key: k, dir: s.key === k ? ((-s.dir) as 1 | -1) : k === "name" ? 1 : -1 }))}
          className={`lowercase ${on ? "text-text-primary" : "hover:text-text-secondary"}`}
          aria-sort={on ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
        >
          {children} {on ? (sort.dir === 1 ? "↑" : "↓") : ""}
        </button>
      </th>
    );
  }

  const unassignedCount = data?.unassigned.length ?? 0;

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
            {data.rooms.length} rooms · cap {data.capacity} · week = mon–sun, new york
          </p>
        )}
      </div>
      <ErrorLine>{err}</ErrorLine>

      {data && (
        <div className="space-y-6 mt-4">
          <button
            type="button"
            onClick={onOpenUnassigned}
            className="w-full sm:w-auto text-left border px-4 py-3 hover:brightness-125 transition"
            style={{
              borderColor: unassignedCount > 0 ? "rgba(245, 158, 11, 0.45)" : "var(--border)",
              background: unassignedCount > 0 ? "rgba(245, 158, 11, 0.06)" : "var(--card)",
            }}
          >
            <span className="font-mono text-2xl text-text-primary tabular-nums">{unassignedCount}</span>
            <span className="font-mono lowercase text-[0.7rem] text-text-muted ml-3">
              approved members without a room →
            </span>
          </button>

          <RoomSettings capacity={data.capacity} autoAssign={data.auto_assign} busy={busy} onSave={act} />

          {data.requests.length > 0 && (
            <div>
              <Kicker>join requests</Kicker>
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
                        · asked {day(r.created_at)}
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
            </div>
          )}

          <div>
            <Kicker>every room</Kicker>
            {data.rooms.length === 0 ? (
              <p className="font-mono text-xs text-text-faint">no rooms yet. the first approved member opens Room 1.</p>
            ) : (
              <div className="border overflow-x-auto" style={{ borderColor: "var(--border)", background: "var(--card)" }}>
                <table className="w-full text-[0.78rem]">
                  <thead>
                    <tr>
                      <SortTh k="name">name</SortTh>
                      <SortTh k="members">members</SortTh>
                      <SortTh k="checkins">checked in this week</SortTh>
                      <th className={TH}>access</th>
                      <th className={TH}>created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((room) => {
                      const full = room.members.length >= data.capacity;
                      return (
                        <tr
                          key={room.id}
                          onClick={() => onOpen(room.id)}
                          className="border-t cursor-pointer hover:bg-white/[0.03]"
                          style={{ borderColor: "var(--border)" }}
                        >
                          <td className={TD}>
                            <button type="button" className="text-left text-text-primary hover:underline" onClick={() => onOpen(room.id)}>
                              {room.name}
                            </button>
                            <span className="font-mono text-[0.6rem] text-text-faint ml-2">#{room.room_number}</span>
                          </td>
                          <td className={`${TD} font-mono tabular-nums`} style={{ color: full ? "#f59e0b" : "var(--text-secondary)" }}>
                            {room.members.length}/{data.capacity}
                            {room.members.length > data.capacity && (
                              <span className="text-[0.6rem] text-text-faint ml-1" title="over the room size; nobody new can join">over</span>
                            )}
                          </td>
                          <td className={`${TD} font-mono tabular-nums text-text-secondary`}>
                            {room.checked_in_week}
                            <span className="text-text-faint">/{room.members.length}</span>
                          </td>
                          <td className={TD}>
                            <StatusChip status={room.status} />
                          </td>
                          <td className={`${TD} font-mono text-[0.65rem] text-text-faint`}>{day(room.created_at)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </SectionShell>
  );
}

// ---------------------------------------------------------------------------
// One room
// ---------------------------------------------------------------------------

type Member = Person & {
  joined_at: string | null;
  last_active_at: string | null;
  last_check_in_at: string | null;
  checked_in_week: boolean;
  is_lead: boolean;
  inactive: boolean;
};
type Week = { week_start: string; checked_in: number; members: number };
type Reply = { id: string; author: string; content: string; created_at: string | null };
type Activity =
  | { kind: "post"; id: string; at: string | null; author: string; room_type: string | null; tag: string | null; content: string; replies: Reply[] }
  | {
      kind: "check_in";
      id: string;
      at: string | null;
      author: string;
      weekly_win: string | null;
      decision: string | null;
      blocker: string | null;
      last_week_rating: string | null;
    };
type Announcement = { id: string; body: string; target: string; cohort_id: string | null; pinned: boolean; created_at: string; scope: string };
type OtherRoom = { id: string; name: string; room_number: number; status: Status; member_count: number };
type Candidate = Person & { current_room_id: string | null; current_room_name: string | null; opt_out_reason: string | null };
type Detail = {
  capacity: number;
  room: { id: string; name: string; room_number: number; status: Status; created_at: string; member_count: number; checked_in_week: number };
  members: Member[];
  activity: Activity[];
  announcements: Announcement[];
  rooms: OtherRoom[];
  candidates: Candidate[];
  inactive_days: number;
  weekly: Week[];
};

const OPT_OUT_NOTE: Record<string, string> = {
  removed: "removed by an admin",
  left: "left their room",
  room_deleted: "their room was deleted",
};

function RoomDetail({ id, onBack, onDeleted }: { id: string; onBack: () => void; onDeleted: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState<Member | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [draft, setDraft] = useState("");

  const load = useCallback(async () => {
    const res = await adminFetch(`/api/admin/rooms/${id}`);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return setErr(json.error ?? "couldn't load this room");
    setErr(null);
    setD(json as Detail);
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  async function act(path: string, body: Record<string, unknown>, done?: string) {
    setBusy(true);
    setErr(null);
    setNote(null);
    const r = await send(path, body);
    setBusy(false);
    if (!r.ok) setErr(r.error ?? "that didn't work");
    else if (done) setNote(done);
    await load();
    return r;
  }

  if (!d) {
    return (
      <SectionShell title="rooms">
        <Btn onClick={onBack}>← all rooms</Btn>
        <ErrorLine>{err}</ErrorLine>
        {!err && <p className="font-mono text-xs text-text-faint mt-4">loading…</p>}
      </SectionShell>
    );
  }

  const { room, capacity } = d;
  const full = room.member_count >= capacity;

  async function rename() {
    const name = await askText(`rename ${room.name}`, { ok: "rename", placeholder: room.name });
    if (!name?.trim() || name.trim() === room.name) return;
    await act("/api/admin/rooms", { action: "rename", cohort_id: room.id, name }, "renamed");
  }

  async function toggleLock() {
    const status = room.status === "locked" ? "open" : "locked";
    await act(
      "/api/admin/rooms",
      { action: "set_status", cohort_id: room.id, status },
      status === "locked" ? "locked: auto-assign skips this room" : "unlocked: open to auto-assign again",
    );
  }

  async function access() {
    const status = await askChoice(`${room.name}: who can get in?`, [
      { value: "open", label: "open: auto-assign fills it", variant: room.status === "open" ? "primary" : "ghost" },
      { value: "invite_only", label: "invite only: invites, requests, admins", variant: room.status === "invite_only" ? "primary" : "ghost" },
      { value: "locked", label: "locked: admins only", variant: room.status === "locked" ? "primary" : "ghost" },
    ]);
    if (!status || status === room.status) return;
    await act("/api/admin/rooms", { action: "set_status", cohort_id: room.id, status }, "access changed");
  }

  async function remove(m: Member) {
    const ok = await askConfirm(
      `remove ${who(m)} from ${room.name}? they become unassigned and stay that way until an admin seats them again.`,
      { ok: "remove", danger: true },
    );
    if (!ok) return;
    await act("/api/admin/rooms", { action: "remove", user_id: m.id }, `${who(m)} removed; now unassigned`);
  }

  async function setLead(m: Member | null) {
    if (m === null) {
      if (!(await askConfirm(`remove ${room.name}'s room lead? the room will have none until you pick someone.`, { ok: "remove lead", danger: true }))) return;
      await act("/api/admin/rooms", { action: "set_lead", cohort_id: room.id, user_id: null }, "room lead removed");
      return;
    }
    const current = d!.members.find((x) => x.is_lead);
    if (current && !(await askConfirm(`make ${who(m)} the room lead? ${who(current)} stops being lead.`, { ok: "make lead" }))) return;
    await act("/api/admin/rooms", { action: "set_lead", cohort_id: room.id, user_id: m.id }, `${who(m)} is now room lead`);
  }

  async function postAnnouncement() {
    if (!draft.trim()) return;
    const r = await act("/api/admin/announcements", { action: "create", target: "room", cohort_id: room.id, body: draft }, "announcement pinned");
    if (r.ok) setDraft("");
  }

  async function removeAnnouncement(a: Announcement) {
    if (!(await askConfirm("delete this announcement? it can't be brought back.", { ok: "delete", danger: true }))) return;
    await act("/api/admin/announcements", { action: "delete", id: a.id }, "announcement deleted");
  }

  return (
    <SectionShell title={room.name}>
      <div className="flex flex-wrap items-center gap-3 -mt-3 mb-5">
        <Btn onClick={onBack}>← all rooms</Btn>
        <StatusChip status={room.status} />
        <p className="font-mono text-[0.7rem] text-text-faint">
          #{room.room_number} · <span style={{ color: full ? "#f59e0b" : undefined }}>{room.member_count}/{capacity}</span> ·{" "}
          {room.checked_in_week} checked in this week ·{" "}
          {(() => {
            const n = d.members.filter((m) => m.inactive).length;
            return n ? <span style={{ color: "#f59e0b" }}>{n} inactive {d.inactive_days}+ days · </span> : null;
          })()}
          created {day(room.created_at)} · you're viewing, not a member
        </p>
      </div>

      <div className="flex flex-wrap gap-2 mb-2">
        <Btn variant="primary" disabled={busy || full} onClick={() => setAdding((v) => !v)} title={full ? "this room is full" : undefined}>
          + add a person
        </Btn>
        <Btn disabled={busy} onClick={rename}>
          rename
        </Btn>
        <Btn disabled={busy} onClick={toggleLock}>
          {room.status === "locked" ? "unlock" : "lock"}
        </Btn>
        <Btn disabled={busy} onClick={access}>
          access…
        </Btn>
        <a
          href={`/cohort/${room.id}`}
          target="_blank"
          rel="noreferrer"
          className="font-mono lowercase text-[0.7rem] px-3 py-2 text-text-secondary hover:brightness-125"
          style={{ border: "1px solid var(--border)", borderRadius: 5 }}
        >
          open as members see it ↗
        </a>
        <Btn variant="danger" disabled={busy} onClick={() => setDeleting(true)} className="sm:ml-auto">
          delete room
        </Btn>
      </div>
      {full && (
        <p className="font-mono text-[0.65rem] text-text-faint">
          this room is full ({capacity}/{capacity}). move or remove someone to free a seat.
        </p>
      )}
      <ErrorLine>{err}</ErrorLine>
      {note && (
        <p className="font-mono text-xs mt-2" style={{ color: "#22c55e" }}>
          {note}
        </p>
      )}

      {adding && !full && (
        <AddPerson
          candidates={d.candidates}
          busy={busy}
          roomName={room.name}
          onClose={() => setAdding(false)}
          onAdd={async (c) => {
            const r = await act(
              "/api/admin/rooms",
              { action: "seat", user_id: c.id, cohort_id: room.id },
              c.current_room_name ? `${who(c)} moved here from ${c.current_room_name}` : `${who(c)} added`,
            );
            if (r.ok) setAdding(false);
          }}
        />
      )}

      <div className="grid gap-6 mt-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="space-y-6 min-w-0">
          <div>
            <Kicker>members</Kicker>
            <div className="border overflow-x-auto" style={{ borderColor: "var(--border)", background: "var(--card)" }}>
              <table className="w-full text-[0.78rem]">
                <thead>
                  <tr>
                    <th className={TH}>name</th>
                    <th className={TH}>joined</th>
                    <th className={TH}>last active</th>
                    <th className={TH}>last check-in</th>
                    <th className={TH}></th>
                  </tr>
                </thead>
                <tbody>
                  {d.members.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 font-mono text-xs text-text-faint">
                        nobody here yet
                      </td>
                    </tr>
                  ) : (
                    d.members.map((m) => (
                      <tr key={m.id} className="border-t" style={{ borderColor: "var(--border)" }}>
                        <td className={TD} style={{ minWidth: 170, ...(m.inactive ? { boxShadow: "inset 2px 0 0 #f59e0b" } : {}) }}>
                          <p className="text-text-secondary flex items-center gap-1.5 flex-wrap">
                            {who(m)}
                            {m.is_lead && <LeadChip />}
                            {m.inactive && <InactiveChip days={d.inactive_days} />}
                          </p>
                          {m.username && <p className="font-mono text-[0.6rem] text-text-faint">@{m.username}</p>}
                        </td>
                        <td className={`${TD} font-mono text-[0.65rem] text-text-faint whitespace-nowrap`}>{day(m.joined_at)}</td>
                        <td className={`${TD} font-mono text-[0.65rem] text-text-faint whitespace-nowrap`}>{day(m.last_active_at)}</td>
                        <td className={`${TD} font-mono text-[0.65rem] whitespace-nowrap`} style={{ color: m.checked_in_week ? "#22c55e" : "var(--text-faint)" }}>
                          {day(m.last_check_in_at)}
                        </td>
                        <td className={`${TD} text-right whitespace-nowrap`}>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setLead(m.is_lead ? null : m)}
                            className="font-mono lowercase text-[0.65rem] px-2 py-1 text-text-muted hover:text-text-primary"
                          >
                            {m.is_lead ? "remove lead" : "make lead"}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setMoving(m)}
                            className="font-mono lowercase text-[0.65rem] px-2 py-1 text-text-muted hover:text-text-primary"
                          >
                            move
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => remove(m)}
                            className="font-mono lowercase text-[0.65rem] px-2 py-1 text-text-muted hover:text-red-400"
                          >
                            remove
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <Kicker>check-ins per week · named only · today's members</Kicker>
            <Card className="!p-3">
              <div className="space-y-1">
                {d.weekly.map((w) => {
                  const pct = w.members ? w.checked_in / w.members : 0;
                  return (
                    <div key={w.week_start} className="grid items-center gap-3" style={{ gridTemplateColumns: "9.5rem minmax(0,1fr) 3.5rem" }}>
                      <span className="font-mono text-[0.65rem] text-text-faint whitespace-nowrap">
                        week of {new Date(w.week_start).toLocaleDateString("en-US", { timeZone: NY_ZONE, month: "short", day: "numeric" })}
                      </span>
                      <div className="h-1.5" style={{ background: "var(--border)", borderRadius: 2 }} aria-hidden>
                        <div className="h-full" style={{ width: `${Math.round(pct * 100)}%`, background: "#58a6ff", borderRadius: 2 }} />
                      </div>
                      <span className="font-mono text-[0.7rem] text-text-secondary tabular-nums text-right">
                        {w.checked_in}/{w.members}
                      </span>
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>

          <div>
            <Kicker>pinned announcements</Kicker>
            <Card>
              <textarea
                rows={2}
                value={draft}
                maxLength={2000}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={`pin a note at the top of ${room.name}`}
              />
              <div className="flex flex-wrap items-center gap-3 mt-2">
                <Btn variant="primary" disabled={busy || !draft.trim()} onClick={postAnnouncement}>
                  pin to this room
                </Btn>
                <p className="font-mono text-[0.6rem] text-text-faint">for the whole app or every room, use the announcements section</p>
              </div>
              {d.announcements.length > 0 && (
                <div className="mt-4 space-y-2">
                  {d.announcements.map((a) => (
                    <div key={a.id} className="border-t pt-2" style={{ borderColor: "var(--border)" }}>
                      <p className="text-text-secondary text-sm whitespace-pre-wrap break-words" style={{ opacity: a.pinned ? 1 : 0.55 }}>
                        {a.body}
                      </p>
                      <div className="flex flex-wrap items-center gap-2 mt-1">
                        <span className="font-mono text-[0.6rem] text-text-faint">
                          {a.scope} · {a.pinned ? "pinned" : "unpinned"} · {day(a.created_at)}
                        </span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => act("/api/admin/announcements", { action: a.pinned ? "unpin" : "pin", id: a.id }, a.pinned ? "unpinned" : "pinned")}
                          className="font-mono lowercase text-[0.6rem] px-1.5 text-text-muted hover:text-text-primary"
                        >
                          {a.pinned ? "unpin" : "pin"}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => removeAnnouncement(a)}
                          className="font-mono lowercase text-[0.6rem] px-1.5 text-text-muted hover:text-red-400"
                        >
                          delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>

        <div className="min-w-0">
          <Kicker>inside the room · newest first · read only</Kicker>
          {d.activity.length === 0 ? (
            <p className="font-mono text-xs text-text-faint">no posts or named check-ins yet</p>
          ) : (
            <div className="space-y-2">
              {d.activity.map((a) => (
                <Card key={`${a.kind}-${a.id}`} className="!p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="text-text-primary text-[0.8rem] truncate">{a.author}</p>
                    <span className="font-mono text-[0.6rem] text-text-faint whitespace-nowrap">
                      {a.kind === "post" ? a.room_type ?? "post" : "check-in"} · {stamp(a.at)}
                    </span>
                  </div>
                  {a.kind === "post" ? (
                    <>
                      <p className="text-text-secondary text-[0.8rem] mt-1 whitespace-pre-wrap break-words">{a.content}</p>
                      {a.replies.length > 0 && (
                        <div className="mt-2 pl-3 space-y-1.5" style={{ borderLeft: "1px solid var(--border)" }}>
                          {a.replies.map((r) => (
                            <p key={r.id} className="text-[0.75rem] text-text-muted break-words">
                              <span className="text-text-secondary">{r.author}</span> {r.content}
                              <span className="font-mono text-[0.55rem] text-text-faint ml-1">{stamp(r.created_at)}</span>
                            </p>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <dl className="mt-1 space-y-0.5 text-[0.75rem]">
                      {(
                        [
                          ["win", a.weekly_win],
                          ["decision", a.decision],
                          ["blocker", a.blocker],
                          ["last week", a.last_week_rating],
                        ] as const
                      )
                        .filter(([, v]) => v)
                        .map(([k, v]) => (
                          <div key={k} className="flex gap-2">
                            <dt className="font-mono text-[0.6rem] text-text-faint w-16 shrink-0 pt-0.5">{k}</dt>
                            <dd className="text-text-secondary break-words min-w-0">{v}</dd>
                          </div>
                        ))}
                    </dl>
                  )}
                </Card>
              ))}
            </div>
          )}
        </div>
      </div>

      {moving && (
        <MovePicker
          member={moving}
          from={room.id}
          rooms={d.rooms}
          capacity={capacity}
          onClose={() => setMoving(null)}
          onPick={async (to) => {
            const target = d.rooms.find((r) => r.id === to);
            setMoving(null);
            await act("/api/admin/rooms", { action: "seat", user_id: moving.id, cohort_id: to }, `${who(moving)} moved to ${target?.name ?? "another room"}`);
          }}
        />
      )}

      {deleting && (
        <DeleteRoom
          room={room}
          rooms={d.rooms}
          capacity={capacity}
          onClose={() => setDeleting(false)}
          onDone={(summary) => {
            setDeleting(false);
            alertOnce(summary);
            onDeleted();
          }}
        />
      )}
    </SectionShell>
  );
}

// A result line that survives going back to the table.
function alertOnce(message: string) {
  void tell(message);
}

// ---------------------------------------------------------------------------
// Add a person
// ---------------------------------------------------------------------------

function AddPerson({
  candidates,
  busy,
  roomName,
  onAdd,
  onClose,
}: {
  candidates: Candidate[];
  busy: boolean;
  roomName: string;
  onAdd: (c: Candidate) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = needle
      ? candidates.filter((c) => [c.full_name, c.username, c.email].some((v) => v?.toLowerCase().includes(needle)))
      : candidates;
    return list.slice(0, 40);
  }, [q, candidates]);
  const unassigned = candidates.filter((c) => !c.current_room_id).length;

  return (
    <Card className="mt-4">
      <div className="flex items-center justify-between gap-2 mb-2">
        <Kicker className="!mb-0">add to {roomName} · approved members, unassigned first ({unassigned} unassigned)</Kicker>
        <button type="button" onClick={onClose} className="font-mono text-[0.65rem] text-text-faint hover:text-text-primary">
          close
        </button>
      </div>
      <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="search name, username, email" className="md:max-w-sm" />
      <div className="mt-3 max-h-80 overflow-y-auto">
        {shown.length === 0 ? (
          <p className="font-mono text-xs text-text-faint py-2">nobody matches</p>
        ) : (
          shown.map((c) => (
            <div key={c.id} className="flex items-center justify-between gap-3 border-t py-2" style={{ borderColor: "var(--border)" }}>
              <div className="min-w-0">
                <p className="text-text-secondary text-[0.8rem] truncate">{who(c)}</p>
                <p className="font-mono text-[0.6rem] text-text-faint truncate">
                  {c.current_room_name
                    ? `in ${c.current_room_name}: adding moves them`
                    : `unassigned${c.opt_out_reason ? ` · ${OPT_OUT_NOTE[c.opt_out_reason] ?? c.opt_out_reason}` : ""}`}
                </p>
              </div>
              <Btn disabled={busy} onClick={() => onAdd(c)}>
                {c.current_room_name ? "move here" : "add"}
              </Btn>
            </div>
          ))
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Dialogs: move, delete
// ---------------------------------------------------------------------------

function Modal({ children, onClose, danger }: { children: React.ReactNode; onClose: () => void; danger?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className="p-0 backdrop:bg-black/60"
      style={{
        width: "min(480px, calc(100vw - 32px))",
        border: `1px solid ${danger ? "rgba(248, 81, 73, 0.6)" : "var(--border)"}`,
        background: "var(--card, #161b22)",
        color: "var(--text-primary, #e6edf3)",
        borderRadius: 6,
      }}
    >
      <div className="p-4">{children}</div>
    </dialog>
  );
}

function RoomOption({
  r,
  capacity,
  selected,
  onSelect,
  free,
}: {
  r: OtherRoom;
  capacity: number;
  selected: boolean;
  onSelect: () => void;
  free?: boolean;
}) {
  const full = r.member_count >= capacity;
  return (
    <button
      type="button"
      disabled={full && !free}
      onClick={onSelect}
      className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left border disabled:opacity-40 disabled:cursor-not-allowed hover:brightness-125"
      style={{
        borderColor: selected ? "rgba(245, 158, 11, 0.6)" : "var(--border)",
        background: selected ? "rgba(245, 158, 11, 0.08)" : "transparent",
        borderRadius: 5,
      }}
    >
      <span className="text-[0.8rem] text-text-secondary truncate">{r.name}</span>
      <span className="font-mono text-[0.65rem] whitespace-nowrap" style={{ color: full ? "#f59e0b" : "var(--text-faint)" }}>
        {r.member_count}/{capacity}
        {full ? " · full" : r.status === "locked" ? " · locked" : ""}
      </span>
    </button>
  );
}

function MovePicker({
  member,
  from,
  rooms,
  capacity,
  onPick,
  onClose,
}: {
  member: Member;
  from: string;
  rooms: OtherRoom[];
  capacity: number;
  onPick: (to: string) => void;
  onClose: () => void;
}) {
  const others = rooms.filter((r) => r.id !== from);
  return (
    <Modal onClose={onClose}>
      <p className="font-mono lowercase text-sm text-text-primary mb-1">move {who(member)} to…</p>
      <p className="font-mono text-[0.65rem] text-text-faint mb-3">full rooms can't be picked</p>
      <div className="space-y-1.5 max-h-80 overflow-y-auto">
        {others.length === 0 ? (
          <p className="font-mono text-xs text-text-faint">there's no other room. create one first.</p>
        ) : (
          others.map((r) => <RoomOption key={r.id} r={r} capacity={capacity} selected={false} onSelect={() => onPick(r.id)} />)
        )}
      </div>
      <div className="flex justify-end mt-4">
        <Btn onClick={onClose}>cancel</Btn>
      </div>
    </Modal>
  );
}

function DeleteRoom({
  room,
  rooms,
  capacity,
  onClose,
  onDone,
}: {
  room: Detail["room"];
  rooms: OtherRoom[];
  capacity: number;
  onClose: () => void;
  onDone: (summary: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const [mode, setMode] = useState<"move" | "unassign">(room.member_count > 0 ? "move" : "unassign");
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const others = rooms.filter((r) => r.id !== room.id);
  const t = others.find((r) => r.id === target);
  const fits = t ? Math.max(0, Math.min(room.member_count, capacity - t.member_count)) : 0;
  const nameOk = typed.trim() === room.name.trim();
  const ready = nameOk && (mode === "unassign" || room.member_count === 0 || !!target);

  async function go() {
    setBusy(true);
    setErr(null);
    const r = await send("/api/admin/rooms", {
      action: "delete",
      cohort_id: room.id,
      confirm_name: typed,
      move_to: mode === "move" && room.member_count > 0 ? target : null,
    });
    setBusy(false);
    if (!r.ok) return setErr(r.error ?? "couldn't delete the room");
    const data = r.data as { moved?: string[]; unassigned?: string[]; posts_archived?: number };
    const moved = data.moved?.length ?? 0;
    const left = data.unassigned?.length ?? 0;
    onDone(
      `${room.name} deleted. ${moved ? `${moved} moved to ${t?.name ?? "the room you chose"}. ` : ""}${
        left ? `${left} now unassigned. ` : ""
      }${data.posts_archived ?? 0} posts archived (recoverable).`,
    );
  }

  return (
    <Modal onClose={onClose} danger>
      <p className="font-mono lowercase text-sm mb-2" style={{ color: "#f87171" }}>
        delete {room.name}
      </p>
      <p className="text-text-secondary text-[0.8rem] mb-4">
        the room goes away for everyone. its posts are archived, not deleted, so they can be recovered. check-ins belong to
        each member and go with them.
      </p>

      {room.member_count > 0 && (
        <div className="mb-4">
          <Kicker>
            {room.member_count === 1 ? "its 1 member" : `its ${room.member_count} members`}
          </Kicker>
          <div className="space-y-1.5">
            <label className="flex items-center gap-2 text-[0.8rem] text-text-secondary cursor-pointer">
              <input type="radio" checked={mode === "move"} onChange={() => setMode("move")} style={{ width: 14, height: 14 }} />
              move them to another room
            </label>
            {mode === "move" && (
              <div className="pl-6 space-y-1.5 max-h-56 overflow-y-auto">
                {others.length === 0 ? (
                  <p className="font-mono text-xs text-text-faint">there's no other room</p>
                ) : (
                  others.map((r) => (
                    <RoomOption key={r.id} r={r} capacity={capacity} selected={r.id === target} onSelect={() => setTarget(r.id)} />
                  ))
                )}
                {t && (
                  <p className="font-mono text-[0.65rem]" style={{ color: fits < room.member_count ? "#f59e0b" : "var(--text-faint)" }}>
                    {fits} of {room.member_count} fit
                    {fits < room.member_count ? `; the other ${room.member_count - fits} (newest seats) go to unassigned` : ""}
                  </p>
                )}
              </div>
            )}
            <label className="flex items-center gap-2 text-[0.8rem] text-text-secondary cursor-pointer">
              <input type="radio" checked={mode === "unassign"} onChange={() => setMode("unassign")} style={{ width: 14, height: 14 }} />
              leave them all unassigned (an admin seats them later)
            </label>
          </div>
        </div>
      )}

      <p className="text-text-secondary text-[0.8rem] mb-2">
        type <span className="font-mono text-amber">{room.name}</span> to confirm
      </p>
      <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={room.name} autoFocus />
      <ErrorLine>{err}</ErrorLine>
      <div className="flex justify-end gap-2 mt-4">
        <Btn onClick={onClose} disabled={busy}>
          cancel
        </Btn>
        <Btn variant="danger" onClick={go} disabled={!ready || busy}>
          {busy ? "deleting…" : "delete room"}
        </Btn>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

export function LeadChip() {
  return (
    <span
      className="font-mono lowercase text-[0.55rem] px-1 py-px"
      style={{ color: "#79c0ff", border: "1px solid rgba(88, 166, 255, 0.4)", background: "rgba(88, 166, 255, 0.08)", borderRadius: 3 }}
    >
      lead
    </span>
  );
}

export function InactiveChip({ days }: { days: number }) {
  return (
    <span
      className="font-mono lowercase text-[0.55rem] px-1 py-px"
      title={`no named check-in for ${days}+ days`}
      style={{ color: "#f59e0b", border: "1px solid rgba(245, 158, 11, 0.4)", background: "rgba(245, 158, 11, 0.08)", borderRadius: 3 }}
    >
      inactive {days}d+
    </span>
  );
}

function RoomSettings({
  capacity,
  autoAssign,
  busy,
  onSave,
}: {
  capacity: number;
  autoAssign: boolean;
  busy: boolean;
  onSave: (body: Record<string, unknown>) => Promise<boolean>;
}) {
  const [size, setSize] = useState(String(capacity));
  useEffect(() => setSize(String(capacity)), [capacity]);
  const n = Number(size);
  const valid = Number.isInteger(n) && n >= 2 && n <= 50;

  async function saveSize() {
    if (!valid || n === capacity) return;
    const msg =
      n < capacity
        ? `lower the room size from ${capacity} to ${n}? nobody is removed; rooms already over ${n} just stop taking new members.`
        : `raise the room size from ${capacity} to ${n}? open rooms with space will start filling again.`;
    if (!(await askConfirm(msg, { ok: "change room size" }))) return;
    await onSave({ action: "settings", capacity: n });
  }

  async function toggleAuto() {
    const msg = autoAssign
      ? "turn automatic room assignment off? newly approved members will stay unassigned until an admin seats them."
      : "turn automatic room assignment on? approved members without a room are placed on their next visit (except anyone who left or was removed).";
    if (!(await askConfirm(msg, { ok: autoAssign ? "turn off" : "turn on" }))) return;
    await onSave({ action: "settings", auto_assign: !autoAssign });
  }

  return (
    <div>
      <Kicker>room settings</Kicker>
      <Card className="flex flex-wrap items-end gap-x-8 gap-y-4">
        <div>
          <label htmlFor="room-size" className="block font-mono lowercase text-[0.6rem] text-text-faint mb-1">
            room size (default cap)
          </label>
          <div className="flex items-center gap-2">
            <input
              id="room-size"
              type="number"
              min={2}
              max={50}
              value={size}
              onChange={(e) => setSize(e.target.value)}
              className="font-mono tabular-nums"
              style={{ width: 80 }}
            />
            <Btn disabled={busy || !valid || n === capacity} onClick={saveSize}>
              save
            </Btn>
          </div>
          {!valid && <p className="font-mono text-[0.6rem] mt-1" style={{ color: "#f87171" }}>a whole number from 2 to 50</p>}
        </div>
        <div>
          <p className="font-mono lowercase text-[0.6rem] text-text-faint mb-1">automatic room assignment</p>
          <div className="flex items-center gap-3">
            <span className="font-mono text-[0.75rem]" style={{ color: autoAssign ? "#22c55e" : "#f59e0b" }}>
              {autoAssign ? "on" : "off"}
            </span>
            <Btn disabled={busy} onClick={toggleAuto} role="switch" aria-checked={autoAssign}>
              turn {autoAssign ? "off" : "on"}
            </Btn>
          </div>
        </div>
        <p className="font-mono text-[0.6rem] text-text-faint basis-full">
          {autoAssign
            ? "approved members go to the first open room with space, or a new one."
            : "approved members stay unassigned; seat them from a room's page."}
        </p>
      </Card>
    </div>
  );
}
