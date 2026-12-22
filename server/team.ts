import { type Action, type Activity, COORDINATOR, type EventMeta, type ProgressItem, type Role, type RoleStatus, type Run, RUNNING, type Stage, type Task, type TimelineEvent } from "../shared.ts";
import type { Store } from "./store.ts";

export const roomOf = (role: string) => `role-${role}`;
const ago = (at: number, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 60 ? `${s} detik` : s < 3_600 ? `${Math.round(s / 60)} menit` : `${Math.floor(s / 3_600)} jam ${Math.round((s % 3_600) / 60)} menit`;
};
/** Bahasa manusia buat nama tool, tanpa path panjang. */
export function stepText(raw: string): string {
  const [tool = "", ...rest] = raw.split(" ");
  const what = rest.join(" ");
  const file = what.split("/").slice(-2).join("/");
  const NAMES: Record<string, string> = { Read: `Baca ${file}`, Edit: `Ubah ${file}`, Write: `Tulis ${file}`, Grep: `Cari "${what.slice(0, 60)}"`, Glob: `Lihat daftar file ${what.slice(0, 60)}` };
  if (NAMES[tool]) return NAMES[tool];
  if (/^\/bin\/|^(ba|z)?sh\b/.test(raw)) return "Jalanin command baca";
  return /^[a-z]+(_[a-z]+)+$/.test(tool) ? tool.replace(/_/g, " ") : raw.slice(0, 120);
}

interface Live {
  run: Run | null;
  chats: { threadId: string; lane: string }[];
  queue: string[];
  actions: Action[];
}

const at = (t: Task, s: Stage | null | undefined, topic: string | null): Activity["task"] => ({ id: t.id, title: t.title, topic, stage: s?.id ?? "", stageTitle: s?.title ?? "", attempt: s?.attempt ?? 0 });

/** Status tiap peran. "working" cuma kalau ada panggilan ke provider yang belum balik. */
export function teamOf(store: Store, roles: (Role & { status: RoleStatus })[], live: Live): Record<string, Activity> {
  const tasks = store.tasks();
  const topic = (t: Task) => store.thread(t.threadId)?.topic ?? null;
  const open = tasks.filter((t) => !["done", "cancelled"].includes(t.state));
  const out: Record<string, Activity> = {};
  for (const r of roles) {
    const unread = r.id === COORDINATOR ? 0 : store.unread({ room: r.id }, seen(store, roomOf(r.id)));
    const make = (state: Activity["state"], note: string, task: Activity["task"] = null, since: number | null = null, heard: number | null = null) => (out[r.id] = { state, note, since, heard, task, unread });
    const run = live.run?.role === r.id ? live.run : null;
    const asked = live.actions.find((a) => a.role === r.id && ["pending", "checking"].includes(a.status));
    const mine = open.filter((t) => t.stages.some((s) => s.role === r.id));
    const latest = mine[0];
    const current = latest && at(latest, latest.stages.find((s) => s.role === r.id && s.status !== "done") ?? latest.stages.findLast((s) => s.role === r.id), topic(latest));
    if (!r.via) make("unavailable", "Belum punya konektor");
    else if (run) {
      const t = store.task(run.taskId)!;
      const task = at(t, t.stages.find((s) => s.id === run.stage), topic(t));
      if (asked) make("waiting", `Nunggu izin: ${asked.claim?.summary ?? asked.tool}`, task, run.since, run.heard);
      else if (run.kind === "review") make("reviewing", `Ngecek ${task!.stageTitle}`, task, run.since, run.heard);
      else make("working", run.kind === "plan" ? "Nyusun brief" : run.what ? stepText(run.what) : task!.stageTitle, task, run.since, run.heard);
    } else if (asked) make("waiting", `Nunggu izin: ${asked.claim?.summary ?? asked.tool}`, current ?? null);
    else if (live.chats.some((c) => c.lane === r.id)) make("working", "Lagi ngejawab chat", null);
    else if (r.status.state === "unavailable") make("offline", r.status.note || "Nggak nyambung", current ?? null);
    else {
      const stuck = mine.find((t) => {
        const s = t.stages.find((x) => x.status === "blocked" || x.status === "running") ?? t.stages.find((x) => x.status === "pending" || x.status === "review");
        return s?.role === r.id && (["stopped", "failed", "reconcile"].includes(t.state) || (t.state === "held" && s.status === "blocked"));
      });
      const queued = mine.find((t) => RUNNING.includes(t.state) && t.stages.some((s) => s.role === r.id && s.status === "pending"));
      const checked = mine.find((t) => t.state === "reviewing" && t.stages.some((s) => s.role === r.id && s.status === "review"));
      const owner = r.id === COORDINATOR ? open.find((t) => ["brief_ready", "result_ready"].includes(t.state)) : undefined;
      const lined = r.id === COORDINATOR ? open.find((t) => live.queue.includes(t.id) && ["briefing", "reviewing"].includes(t.state)) : undefined;
      if (stuck) make("blocked", stuck.state === "reconcile" ? "Ada aksi yang perlu lu cek" : (stuck.error ?? "Task berhenti, nunggu lu lanjutin"), at(stuck, stuck.stages.find((s) => s.role === r.id && s.status !== "done"), topic(stuck)));
      else if (queued) make("queued", `Antre: ${queued.stages.find((s) => s.role === r.id && s.status === "pending")!.title}`, at(queued, queued.stages.find((s) => s.role === r.id && s.status === "pending"), topic(queued)));
      else if (lined) make("queued", `Antre: ${lined.title}`, at(lined, null, topic(lined)));
      else if (owner) make("waiting", `${owner.state === "brief_ready" ? "Brief" : "Hasil"} nunggu keputusan lu: ${owner.title}`, at(owner, null, topic(owner)));
      else if (checked) make("ready", "Hasilnya lagi dicek ChatGPT", current ?? null);
      else make("ready", r.title, current ?? null);
    }
  }
  return out;
}

/**
 * Task dari sebelum ada chat peran dikasih penanda siapa ke siapa, dibaca dari catatan lamanya. Isi event
 * nggak diubah dan nggak disalin. Aman dijalanin berkali-kali.
 */
export function backfill(store: Store, roles: Role[]): number {
  let n = 0;
  for (const t of store.tasks()) {
    const events = store.events(t.id);
    if (events.some((e) => e.meta)) continue;
    let stage: Stage | null = null;
    let attempt = 0;
    const tries = new Map<string, number>();
    const topic = store.thread(t.threadId)?.topic ?? null;
    const put = (e: TimelineEvent, m: Pick<EventMeta, "room" | "from" | "to" | "type"> & { status?: EventMeta["status"]; stage?: Stage | null }) => {
      const at = m.stage === undefined ? stage : m.stage;
      store.setMeta(e.id, { room: m.room, from: m.from, to: m.to, type: m.type, taskId: t.id, stage: at?.id ?? null, attempt: at ? attempt : null, topic, threadId: t.threadId, artifacts: m.type === "result" ? t.artifacts.filter((a) => a.stage === at?.id && a.attempt === attempt).map((a) => a.id) : [], status: m.status ?? null });
      n++;
    };
    events.forEach((e, i) => {
      const given = e.lane === "app" && /^Diserahin ke (.+?): (.+)$/.exec(e.text);
      const fixing = e.lane === COORDINATOR && /^Brief perbaikan buat (.+?): /.exec(e.text);
      if (given) {
        stage = t.stages.find((s) => s.title === given[2]) ?? null;
        attempt = Math.min((tries.get(stage?.id ?? "") ?? 0) + 1, stage?.attempt || 1);
        if (stage) tries.set(stage.id, attempt), put(e, { room: stage.role, from: COORDINATOR, to: stage.role, type: "assignment", status: "delivered" });
      } else if (fixing) {
        const role = roles.find((r) => r.name === fixing[1])?.id;
        if (role) put(e, { room: role, from: COORDINATOR, to: role, type: "correction", status: "delivered" });
      } else if (e.lane !== "app" && e.lane !== "lu" && e.lane !== COORDINATOR) {
        const rest = events.slice(i + 1);
        const next = rest.findIndex((x) => x.lane === COORDINATOR && x.kind === "message");
        const last = e.kind === "message" && next >= 0 && !rest.slice(0, next).some((x) => x.lane === e.lane);
        put(e, { room: e.lane, from: e.lane, to: COORDINATOR, type: last ? "result" : e.kind === "message" ? "progress" : "step", status: last ? "delivered" : null });
      } else if (e.lane === COORDINATOR && e.kind === "message" && stage) put(e, { room: (stage as Stage).role, from: COORDINATOR, to: (stage as Stage).role, type: "review", status: "delivered" });
      else if (e.lane === "lu" && stage && e.kind !== "message") put(e, { room: (stage as Stage).role, from: "lu", to: (stage as Stage).role, type: "step" });
    });
  }
  return n;
}

export const seen = (store: Store, thread: string) => store.get<number>(`seen:${thread}`) ?? 0;

/** Langkah terakhir yang dilaporin worker sendiri buat percobaan ini. */
export function progressOf(store: Store, taskId: string, stage: string, attempt: number): ProgressItem[] {
  const e = store.events(taskId).findLast((x) => x.kind === "progress" && x.meta?.stage === stage && x.meta.attempt === attempt);
  return e ? JSON.parse(e.text) : [];
}

/** Jawaban status dari data app. Nggak ada model yang dipanggil, jadi isinya cuma yang beneran kecatat. */
export function statusText(store: Store, name: string, a: Activity): string {
  const t = a.task && store.task(a.task.id);
  const s = t?.stages.find((x) => x.id === a.task!.stage);
  const HEAD: Record<Activity["state"], string> = {
    working: "lagi kerja", reviewing: "lagi ngecek hasil", waiting: "nunggu lu", blocked: "ketahan", queued: "lagi antre", ready: "lagi nganggur", offline: "nggak nyambung", unavailable: "belum terhubung",
  };
  const lines = [`**${name} ${HEAD[a.state]}.** ${a.note}.`];
  if (t && s) {
    lines.push(`Task: ${t.title}, tahap ${t.stages.indexOf(s) + 1} dari ${t.stages.length} (${s.title}${s.attempt > 1 ? `, percobaan ${s.attempt}` : ""}).`);
    if (a.since) lines.push(`Jalan sejak ${ago(a.since)} lalu, kabar terakhir ${ago(a.heard ?? a.since)} lalu.`);
    const steps = progressOf(store, t.id, s.id, s.attempt);
    if (steps.length) lines.push(steps.map((x) => `- ${{ done: "✓", active: "●", todo: "○" }[x.status]} ${x.text}`).join("\n"));
    const last = store.events(t.id).findLast((e) => e.meta?.room === s.role && e.lane === s.role && e.kind === "message");
    if (last) lines.push(`Pesan terakhirnya: ${last.text.length > 400 ? `${last.text.slice(0, 400)}…` : last.text}`);
  }
  return lines.join("\n\n");
}
