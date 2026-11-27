"use client";

import { Fragment, useEffect, useState, useCallback } from "react";
import { adminFetch } from "../lib/api";
import { askConfirm } from "../dialog";
import { InactiveChip, LeadChip } from "./Rooms";
import { SectionShell } from "./Overview";

type User = {
  id: string;
  full_name: string | null;
  email: string | null;
  username: string | null;
  stage: string | null;
  status: string;
  tier: string;
  trust_score: number;
  created_at: string;
  last_active_at: string | null;
  what_they_are_building: string | null;
  bio: string | null;
  referred_by_name: string | null;
  room_id: string | null;
  room_name: string | null;
  cohort_zero: boolean;
  is_room_lead: boolean;
  inactive: boolean;
  last_check_in_at: string | null;
};
type RoomOpt = { id: string; name: string };

const FILTERS = [
  "all",
  "pending",
  "approved",
  "suspended",
  "tier_free",
  "tier_member",
  "tier_partner",
  "cohort_zero",
] as const;

export default function UsersSection({ initialRoom = "" }: { initialRoom?: string } = {}) {
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("all");
  // "" = any room, "unassigned", or a room id.
  const [room, setRoom] = useState(initialRoom);
  const [rooms, setRooms] = useState<RoomOpt[]>([]);
  const [inactiveDays, setInactiveDays] = useState(7);
  const [inactiveOnly, setInactiveOnly] = useState(false);
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmDelete, setConfirmDelete] = useState<User | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (filter !== "all") params.set("filter", filter);
    if (room) params.set("room", room);
    try {
      const res = await adminFetch(`/api/admin/users?${params.toString()}`);
      if (res.ok) {
        const json = await res.json();
        setUsers(json.users ?? []);
        setRooms(json.rooms ?? []);
        setInactiveDays(json.inactive_days ?? 7);
      }
    } finally {
      setLoading(false);
    }
  }, [q, filter, room]);

  useEffect(() => {
    load();
  }, [load]);

  async function act(action: string, body: Record<string, any>) {
    const res = await adminFetch("/api/admin/users/action", {
      method: "POST",
      body: JSON.stringify({ action, ...body }),
    });
    if (res.ok) {
      setSelected(new Set());
      await load();
    } else {
      const j = await res.json().catch(() => ({}));
      alert(j.error ?? "failed");
    }
  }

  function toggle(id: string) {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelected(next);
  }

  return (
    <SectionShell title="users">
      <div className="flex flex-col md:flex-row gap-2 md:items-center mb-3">
        <input
          placeholder="search by name, email, username"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") load();
          }}
          className="md:max-w-sm"
        />
        <button
          onClick={load}
          className="font-mono lowercase text-[0.7rem] px-3 py-2 border"
          style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
        >
          search
        </button>
      </div>

      <div className="flex flex-wrap gap-1 mb-4">
        {FILTERS.map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`font-mono lowercase text-[0.65rem] px-2.5 py-1.5 border ${
              filter === f ? "text-text-primary" : "text-text-muted"
            }`}
            style={{
              borderColor: filter === f ? "#f59e0b" : "var(--border)",
              background: filter === f ? "rgba(245, 158, 11,0.08)" : "transparent",
            }}
          >
            {f}
          </button>
        ))}
        <select
          value={room}
          onChange={(e) => setRoom(e.target.value)}
          aria-label="filter by room"
          className="font-mono text-[0.65rem] lowercase ml-0 md:ml-2"
          style={{
            width: "auto",
            padding: "5px 8px",
            borderColor: room ? "#f59e0b" : undefined,
            color: room ? "var(--text-primary)" : undefined,
          }}
        >
          <option value="">room: any</option>
          <option value="unassigned">room: unassigned (approved)</option>
          {rooms.map((r) => (
            <option key={r.id} value={r.id}>
              room: {r.name}
            </option>
          ))}
        </select>
        <button
          onClick={() => setInactiveOnly((v) => !v)}
          aria-pressed={inactiveOnly}
          className={`font-mono lowercase text-[0.65rem] px-2.5 py-1.5 border ${inactiveOnly ? "text-text-primary" : "text-text-muted"}`}
          style={{
            borderColor: inactiveOnly ? "#f59e0b" : "var(--border)",
            background: inactiveOnly ? "rgba(245, 158, 11,0.08)" : "transparent",
          }}
        >
          inactive {inactiveDays}d+ ({users.filter((u) => u.inactive).length})
        </button>
      </div>

      {selected.size > 0 && (
        <div
          className="flex items-center gap-2 mb-3 p-2 border"
          style={{ borderColor: "rgba(245, 158, 11,0.4)", background: "rgba(245, 158, 11,0.06)" }}
        >
          <span className="font-mono text-[0.65rem] lowercase text-text-muted">
            {selected.size} selected
          </span>
          <button
            onClick={() => act("approve", { ids: Array.from(selected) })}
            className="font-mono text-[0.65rem] lowercase px-2 py-1 border"
            style={{ borderColor: "var(--border)", color: "#22c55e" }}
          >
            bulk approve
          </button>
          <button
            onClick={async () => {
              if (await askConfirm(`tag ${selected.size} selected as Cohort Zero?`, { ok: "tag cohort zero" })) {
                act("cohort_zero", { ids: Array.from(selected), value: true });
              }
            }}
            className="font-mono text-[0.65rem] lowercase px-2 py-1 border"
            style={{ borderColor: "rgba(245, 158, 11, 0.45)", color: "#f59e0b" }}
          >
            + cohort zero
          </button>
          <button
            onClick={async () => {
              if (await askConfirm(`remove the Cohort Zero tag from ${selected.size} selected?`, { ok: "remove tag", danger: true })) {
                act("cohort_zero", { ids: Array.from(selected), value: false });
              }
            }}
            className="font-mono text-[0.65rem] lowercase px-2 py-1 border"
            style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
          >
            − cohort zero
          </button>
          <select
            onChange={(e) => {
              if (e.target.value) {
                act("change_tier", { ids: Array.from(selected), tier: e.target.value });
                e.target.value = "";
              }
            }}
            defaultValue=""
            className="font-mono text-[0.65rem] lowercase"
            style={{ width: "auto" }}
          >
            <option value="">bulk change tier…</option>
            <option value="free">free</option>
            <option value="member">member</option>
            <option value="partner">partner</option>
          </select>
          <button
            onClick={() => setSelected(new Set())}
            className="font-mono text-[0.65rem] lowercase text-text-faint ml-auto"
          >
            clear
          </button>
        </div>
      )}

      <div className="border overflow-x-auto" style={{ borderColor: "var(--border)", background: "var(--card)" }}>
        <table className="w-full text-[0.78rem]">
          <thead>
            <tr className="font-mono lowercase text-[0.6rem] text-text-faint">
              <th className="text-left px-3 py-2 w-8"></th>
              <th className="text-left px-3 py-2">name</th>
              <th className="text-left px-3 py-2">email</th>
              <th className="text-left px-3 py-2">room</th>
              <th className="text-left px-3 py-2">stage</th>
              <th className="text-left px-3 py-2">tier</th>
              <th className="text-left px-3 py-2">status</th>
              <th className="text-left px-3 py-2">trust</th>
              <th className="text-left px-3 py-2">joined</th>
              <th className="text-left px-3 py-2">last_active</th>
              <th className="text-left px-3 py-2">actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && users.length === 0 ? (
              <tr><td colSpan={11} className="px-3 py-6 font-mono text-xs text-text-faint">loading…</td></tr>
            ) : users.length === 0 ? (
              <tr><td colSpan={11} className="px-3 py-6 font-mono text-xs text-text-faint">no users</td></tr>
            ) : (
              users.filter((u) => !inactiveOnly || u.inactive).map((u) => (
                <Fragment key={u.id}>
                <tr className="border-t" style={{ borderColor: "var(--border)" }}>
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      checked={selected.has(u.id)}
                      onChange={() => toggle(u.id)}
                      style={{ width: 14, height: 14, padding: 0 }}
                    />
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      <div
                        className="w-6 h-6 flex items-center justify-center font-mono text-[0.6rem]"
                        style={{ background: "var(--card-elev)", color: "var(--text-muted)" }}
                      >
                        {(u.full_name ?? u.username ?? "?")[0]?.toUpperCase()}
                      </div>
                      <div>
                        <p className="text-text-secondary flex items-center gap-1.5 flex-wrap">
                          {u.full_name ?? "—"}
                          {u.cohort_zero && (
                            <span
                              className="font-mono lowercase text-[0.55rem] px-1 py-px"
                              style={{ color: "#f59e0b", border: "1px solid rgba(245, 158, 11, 0.4)", background: "rgba(245, 158, 11, 0.08)", borderRadius: 3 }}
                            >
                              cohort zero
                            </span>
                          )}
                        </p>
                        {u.username && (
                          <p className="font-mono text-[0.6rem] text-text-faint lowercase">@{u.username}</p>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-2 font-mono text-[0.7rem] text-text-muted lowercase">{u.email}</td>
                  <td className="px-3 py-2 text-[0.72rem] whitespace-nowrap">
                    {u.room_name ? (
                      <span className="text-text-secondary inline-flex items-center gap-1.5 flex-wrap">
                        {u.room_name}
                        {u.is_room_lead && <LeadChip />}
                        {u.inactive && <InactiveChip days={inactiveDays} />}
                      </span>
                    ) : (
                      <span className="font-mono text-[0.65rem] text-text-faint lowercase">unassigned</span>
                    )}
                  </td>
                  <td className="px-3 py-2 font-mono text-[0.65rem] text-text-muted lowercase">
                    {u.stage ?? "—"}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className="font-mono text-[0.6rem] lowercase px-1.5 py-0.5"
                      style={{ background: "var(--card-elev)", color: "var(--text-muted)" }}
                    >
                      {u.tier ?? "free"}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <StatusPill status={u.status} />
                  </td>
                  <td className="px-3 py-2 font-mono text-[0.7rem] text-text-muted">{u.trust_score}</td>
                  <td className="px-3 py-2 font-mono text-[0.6rem] text-text-faint">
                    {u.created_at?.slice(0, 10)}
                  </td>
                  <td className="px-3 py-2 font-mono text-[0.6rem] text-text-faint">
                    {u.last_active_at?.slice(0, 10) ?? "—"}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {u.status === "pending" && (
                        <ActionBtn onClick={() => act("approve", { id: u.id })}>approve</ActionBtn>
                      )}
                      {u.status === "approved" && (
                        <ActionBtn onClick={() => act("suspend", { id: u.id })} color="#ef4444">
                          suspend
                        </ActionBtn>
                      )}
                      {u.status === "suspended" && (
                        <ActionBtn onClick={() => act("unsuspend", { id: u.id })}>unsuspend</ActionBtn>
                      )}
                      <select
                        value={u.tier ?? "free"}
                        onChange={(e) => act("change_tier", { id: u.id, tier: e.target.value })}
                        className="font-mono text-[0.6rem] lowercase"
                        style={{ width: "auto", padding: "2px 4px" }}
                      >
                        <option value="free">free</option>
                        <option value="member">member</option>
                        <option value="partner">partner</option>
                      </select>
                      {u.username && (
                        <a
                          href={`/profile/${u.username}`}
                          target="_blank"
                          className="font-mono text-[0.6rem] lowercase px-2 py-1 border"
                          style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
                        >
                          view
                        </a>
                      )}
                      <ActionBtn
                        onClick={async () => {
                          const msg = u.cohort_zero
                            ? `remove the Cohort Zero tag from ${u.full_name ?? "this member"}?`
                            : `tag ${u.full_name ?? "this member"} as Cohort Zero?`;
                          if (await askConfirm(msg, { ok: u.cohort_zero ? "remove tag" : "tag", danger: u.cohort_zero })) {
                            act("cohort_zero", { id: u.id, value: !u.cohort_zero });
                          }
                        }}
                        color={u.cohort_zero ? "var(--text-muted)" : "#f59e0b"}
                      >
                        {u.cohort_zero ? "− cohort zero" : "+ cohort zero"}
                      </ActionBtn>
                      <ActionBtn onClick={() => setConfirmDelete(u)} color="#ef4444">
                        delete
                      </ActionBtn>
                    </div>
                  </td>
                </tr>
                {u.status === "pending" && <Application user={u} />}
                </Fragment>
              ))
            )}
          </tbody>
        </table>
      </div>

      {confirmDelete && (
        <DeleteModal
          user={confirmDelete}
          onClose={() => setConfirmDelete(null)}
          onConfirm={async (typed) => {
            await act("delete", { id: confirmDelete.id, confirm_username: typed });
            setConfirmDelete(null);
          }}
        />
      )}
    </SectionShell>
  );
}

// What they told us at signup, shown under each pending member in the queue.
function Application({ user }: { user: User }) {
  const rows: [string, string | null][] = [
    ["building", user.what_they_are_building],
    ["stage", user.stage],
    ["bio", user.bio],
    ["signed up", user.created_at ? new Date(user.created_at.endsWith("Z") ? user.created_at : `${user.created_at}Z`).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) : null],
    ["referred by", user.referred_by_name],
  ];
  return (
    <tr style={{ background: "rgba(245, 158, 11, 0.03)" }}>
      <td></td>
      <td colSpan={10} className="px-3 pb-3 pt-0">
        <dl className="grid gap-x-4 gap-y-1 text-[0.75rem]" style={{ gridTemplateColumns: "max-content minmax(0, 1fr)" }}>
          {rows.map(([k, v]) => (
            <Fragment key={k}>
              <dt className="font-mono lowercase text-[0.6rem] text-text-faint pt-0.5">{k}</dt>
              <dd className={`break-words whitespace-pre-wrap ${v ? "text-text-secondary" : "text-text-faint"}`} style={{ maxWidth: "70ch" }}>
                {v?.trim() || (k === "referred by" ? "nobody" : "not given")}
              </dd>
            </Fragment>
          ))}
        </dl>
      </td>
    </tr>
  );
}

function StatusPill({ status }: { status: string }) {
  const colors: Record<string, string> = {
    pending: "#f59e0b",
    approved: "#22c55e",
    suspended: "#ef4444",
  };
  return (
    <span
      className="font-mono text-[0.6rem] lowercase px-1.5 py-0.5"
      style={{
        background: `${colors[status] ?? "#6e7681"}22`,
        color: colors[status] ?? "#8b949e",
      }}
    >
      {status}
    </span>
  );
}

function ActionBtn({
  children,
  onClick,
  color = "var(--text-muted)",
}: {
  children: React.ReactNode;
  onClick: () => void;
  color?: string;
}) {
  return (
    <button
      onClick={onClick}
      className="font-mono text-[0.6rem] lowercase px-2 py-1 border"
      style={{ borderColor: "var(--border)", color }}
    >
      {children}
    </button>
  );
}

function DeleteModal({
  user,
  onClose,
  onConfirm,
}: {
  user: User;
  onClose: () => void;
  onConfirm: (typed: string) => void;
}) {
  const [typed, setTyped] = useState("");
  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center px-4"
      style={{ background: "rgba(0,0,0,0.7)" }}
      onClick={onClose}
    >
      <div
        className="w-full max-w-md border p-5"
        style={{ background: "var(--card-elev)", borderColor: "#ef4444" }}
        onClick={(e) => e.stopPropagation()}
      >
        <p className="font-mono text-xs lowercase text-red-400 mb-2">delete user</p>
        <p className="text-text-secondary text-sm mb-4">
          this will permanently delete this user and all their content. type{" "}
          <span className="font-mono text-amber">{user.username ?? "(no username)"}</span> to confirm.
        </p>
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="username"
          autoFocus
        />
        <div className="flex justify-end gap-2 mt-4">
          <button
            onClick={onClose}
            className="font-mono lowercase text-[0.7rem] px-3 py-1.5 border"
            style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
          >
            cancel
          </button>
          <button
            onClick={() => onConfirm(typed)}
            disabled={typed !== user.username}
            className="font-mono lowercase text-[0.7rem] px-3 py-1.5 disabled:opacity-50"
            style={{ background: "#f85149", color: "#e6edf3" }}
          >
            delete permanently
          </button>
        </div>
      </div>
    </div>
  );
}
