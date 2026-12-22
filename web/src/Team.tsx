import { useEffect, useState } from "react";
import { COORDINATOR, type Activity, ROLE_STATE, type RoleState, type RunRecord, stateLabel, type Task } from "../../shared.ts";
import { Icon, type IconName } from "./icons.tsx";
import { tint, useApp, useRole } from "./ui.tsx";

const GLYPH: Record<string, IconName> = { chatgpt: "compass", claude: "code", astra: "box", horror: "eye", audio: "wave" };

export function Avatar({ id, state }: { id: string; state?: RoleState }) {
  const r = useRole(id);
  return <span className={`avatar ${state ?? ""}`} style={tint(r.color)} aria-hidden="true">{GLYPH[id] ? <Icon name={GLYPH[id]} /> : r.name[0]}</span>;
}

/** Chat tujuan sebuah peran: ChatGPT pakai obrolan utama, sisanya chat permanennya sendiri. */
export const roomId = (s: ReturnType<typeof useApp>["s"], role: string) => (role === COORDINATOR ? s.main : (s.threads.find((t) => t.role === role)?.id ?? null));

export function TeamList({ selected }: { selected: string | null }) {
  const { s, open } = useApp();
  return (
    <section className="crew" aria-label="Tim produksi">
      <h2>Tim produksi</h2>
      <ul>
        {s.roles.map((r) => {
          const a = s.team[r.id];
          const to = roomId(s, r.id);
          if (!a || !to) return null;
          const unread = r.id === COORDINATOR ? (s.unread[to] ?? 0) : a.unread;
          // Waktu lagi kerja, yang ditampilin kerjaannya. Selain itu cukup statusnya.
          const busy = a.state === "working" || a.state === "reviewing";
          // ChatGPT bisa lagi kerja di obrolan lain, jadi kliknya ke tempat kejadiannya.
          const here = r.id === COORDINATOR && a.state !== "available" && a.threadId && s.threads.some((t) => t.id === a.threadId) ? a.threadId : to;
          return (
            <li key={r.id}>
              <button type="button" aria-current={selected === to || undefined} onClick={() => open(here)} title={`${r.title}. ${ROLE_STATE[a.state]}: ${a.note}`}>
                <Avatar id={r.id} state={a.state} />
                <span><b>{r.name}</b><small className={a.state}>{busy ? <><span className="sr">{ROLE_STATE[a.state]}: </span>{a.note}</> : ROLE_STATE[a.state]}</small></span>
                {unread > 0 && <em aria-label={`${unread} belum dibaca`}>{unread}</em>}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, [on]);
}
export const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** Ringkasan satu penugasan di chat utama. Isinya ganti sendiri, jadi nggak nambah pesan baru. */
export function ActivityCard({ task }: { task: Task }) {
  const { s, open, panel } = useApp();
  const live = s.run?.taskId === task.id ? s.run : null;
  const stage = task.stages.find((x) => x.id === live?.stage) ?? task.stages.find((x) => ["running", "review", "blocked"].includes(x.status)) ?? task.stages.find((x) => x.status === "pending");
  const who = live?.role ?? (task.state === "working" && stage ? stage.role : COORDINATOR);
  const role = useRole(who);
  const a: Activity | undefined = s.team[who];
  const n = stage ? task.stages.indexOf(stage) + 1 : 0;
  const other = s.tasks.find((t) => t.id === s.activeTaskId && t.id !== task.id);
  const mine = a?.task?.id === task.id && a.state !== "available";
  useTick(!!live);
  return (
    <div className="activity" style={tint(role.color)} role="status">
      <Avatar id={who} state={mine ? a.state : undefined} />
      <div>
        <p><strong>{role.name}</strong> {role.title}</p>
        <p className="now">{mine ? (a.state === "permission" ? `Nunggu izin: ${a.note}` : a.note) : other ? `Antre, nunggu "${other.title}" selesai` : stateLabel(task, s)}</p>
        <small>{stage && `Tahap ${n} dari ${task.stages.length}, ${stage.title}`}{live && `. Jalan ${clock(Date.now() - live.since)}`}</small>
      </div>
      <div className="row">
        {who !== COORDINATOR && roomId(s, who) && <button type="button" onClick={() => open(roomId(s, who))}>Buka chat {role.name}</button>}
        <button type="button" onClick={() => panel({ kind: "task", id: task.id })}>Lihat task</button>
      </div>
    </div>
  );
}

const RUN: Record<RunRecord["status"], string> = { running: "Lagi jalan", passed: "Lolos", failed: "Gagal", technical: "Kendala alat", stopped: "Dihentikan" };

export function RunCard({ run: r }: { run: RunRecord }) {
  const { panel } = useApp();
  const live = r.status === "running";
  useTick(live);
  return (
    <div className={`runcard ${r.status}`}>
      <p><i className="dot" /><strong>{r.title}</strong><span>{RUN[r.status]}</span></p>
      {r.progress && <><progress value={r.progress.done} max={r.progress.total} aria-label="Kasus yang selesai" /><small>{r.progress.done}/{r.progress.total} kasus</small></>}
      {r.reason && <p className="why">{r.reason}</p>}
      <div className="row"><small>{r.runtime ?? "Dijalanin app"}, {clock((r.endedAt ?? Date.now()) - r.startedAt)}{r.exit !== null && `, exit ${r.exit}`}{r.outputs.length > 0 && `, ${r.outputs.length} file`}</small><button type="button" className="link" onClick={() => panel({ kind: "run", id: r.id })}>Detail eksekusi</button></div>
    </div>
  );
}
