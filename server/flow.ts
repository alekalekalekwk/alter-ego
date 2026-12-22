import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type Action, type Artifact, type CheckStatus, COORDINATOR, type Decision, type EventMeta, interrupted, type Lane, type Heritage, MAX_AUTO_REVISIONS, type MessageType, nextStep, type Review, type Preflight, type Proof, type Role, type Run, type RunRecord, RUNNING,
  type Stage, STATE_LABEL, type State, successor, type Task, type TimelineEvent, type Usage,
} from "../shared.ts";
import { Access, canon, pathsOf, short } from "./access.ts";
import type { Agents, Outcome, RunContext } from "./agents.ts";
import { Backups } from "./backup.ts";
import { WORKSPACE } from "./config.ts";
import { BadAction } from "./errors.ts";
import { criteriaFor, downstream, settle } from "./evidence.ts";
import { redact } from "./facts.ts";
import { sha256 } from "./files.ts";
import { heritageText, inherit } from "./heritage.ts";
import type { Choice, Ledger } from "./ledger.ts";
import type { Recall, RecallInput } from "./recall.ts";
import { keep, keepMedia } from "./media.ts";
import { agreedBrief, decisionList, handoff, handoffPath, locked, saveHandoff } from "./memory.ts";
import { checkPlan, sameText, TOOL_NAMES } from "./plan.ts";
import { insideWorkspace } from "./policy.ts";
import { alternatives, lacking, Preflights, referencePaths } from "./preflight.ts";
import { recovery } from "./recovery.ts";
import type { Roles } from "./roles.ts";
import { Runner } from "./runner.ts";
import type { Store } from "./store.ts";
import { prove } from "./verify.ts";

/** Permintaan bukti nggak ngabisin jatah revisi, tapi tetap dibatesin supaya nggak muter terus. */
const MAX_EVIDENCE = 2;

/** Yang nolak, supaya owner dan AI tahu harus benerin di mana. */
const WHO: Record<string, string> = { macos: "macOS", role: "Batas peran", secret: "Pengaman Duo Studio" };
const canonOr = (path: string) => {
  try {
    return canon(path);
  } catch {
    return path;
  }
};

const FIX: Record<string, string> = {
  dependency: "Pasang paketnya sendiri, atau minta ChatGPT pakai cara tanpa paket itu.",
  denied: "Izinin eksekusinya, atau minta cara lain.",
  permission: "Buka foldernya di Pengaturan, Izin folder.",
  policy: "Nyalain operasinya di Pengaturan, Eksekusi lokal.",
  timeout: "Naikin batas waktunya atau pecah tesnya jadi lebih kecil.",
  unavailable: "Pasang runtime-nya sendiri, atau minta ChatGPT pakai cara lain.",
};

const unique = (names: string[]) => [...new Set(names)];
const preflightText = (p: Preflight) => p.rows.map((r) => `- [${{ ok: "terbukti", missing: "nggak ada", ask: "minta izin sekali", unknown: "belum tahu" }[r.state]}] ${r.label}${r.note ? `: ${r.note}` : ""}`).join("\n");

/** Hasil eksekusi buat worker: angkanya apa adanya, dan kendala alat dibedain dari tes yang gagal. */
function runText(r: RunRecord): string {
  const head = { running: "Masih jalan", passed: "LOLOS", failed: "GAGAL", technical: "KENDALA ALAT", stopped: "DIHENTIIN" }[r.status];
  return [
    `${head}: ${r.title}${r.exit !== null ? ` (exit ${r.exit})` : ""}${r.reason ? `. ${r.reason}` : ""}`,
    r.status === "technical" && "Jangan ulang dengan kondisi yang sama. Cari cara lain yang sah, atau panggil lapor_kendala lalu selesaiin laporanmu.",
    r.runtime && `Runtime: ${r.runtime}. Hash script: ${r.scriptHash}.`,
    r.outputs.length && `File:\n${r.outputs.slice(0, 60).map((o) => `- ${o.name} (${o.size} byte, sha256 ${o.hash})`).join("\n")}`,
    r.stdout && `stdout:\n${r.stdout.slice(-12_000)}`,
    r.stderr && `stderr:\n${r.stderr.slice(-6_000)}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Yang ngejalanin rencana ChatGPT. Cuma satu tahap yang jalan di satu waktu, lintas semua obrolan,
 * dan setiap tahap balik ke ChatGPT buat direview.
 */
export class Flow {
  private queue: string[] = [];
  private active: { taskId: string; abort: AbortController } | null = null;
  /** Eksekusi yang beneran hidup. Cuma ada selama panggilan ke provider belum balik. */
  private run: Run | null = null;
  private told = 0;

  constructor(
    private store: Store,
    private agents: Agents,
    private roles: Roles,
    private ledger: Ledger,
    private hooks: { changed: () => void; event: (e: TimelineEvent) => void; saved?: (t: Task) => void; accepted?: (t: Task) => void },
    private memory?: Recall,
    private access = new Access(store),
    private backups = new Backups(store, access),
    private runner = new Runner(store, access, backups),
  ) {
    this.preflights = new Preflights(access, runner, backups);
  }

  private preflights: Preflights;

  state() {
    return { activeTaskId: this.active?.taskId ?? null, queue: [...this.queue], run: this.run };
  }

  recover(unsure: string[]) {
    // Pesan yang belum sempat sampai waktu app mati ditandai gagal, bukan dikirim ulang.
    for (const t of this.store.tasks()) {
      for (const e of this.store.events(t.id)) if (e.meta?.status === "sent") this.store.patchMeta(e.id, { status: "failed" });
    }
    for (const id of unsure) {
      const t = this.store.task(id);
      if (t && t.state !== "reconcile") this.move(t, { state: "reconcile", resumeState: t.resumeState ?? "working" });
    }
  }

  create(threadId: string, request: string, images: string[] = [], more: Pick<Partial<Task>, "parent" | "title"> = {}): Task {
    const text = request.trim();
    if (!text) throw new BadAction("Permintaannya masih kosong.");
    if (!this.store.thread(threadId)) throw new BadAction("Obrolannya nggak ketemu.");
    const now = Date.now();
    const task = this.store.save({
      id: randomUUID().slice(0, 8), threadId, title: text.split("\n")[0]!.slice(0, 60), request: text, images, state: "briefing", resumeState: null,
      briefVersion: 0, brief: null, briefs: [], stages: [], artifacts: [], checks: {}, reviews: [], round: 0, evidenceRound: 0, note: null, ownerNotes: [],
      decision: null, coordinatorSession: null, usage: {}, pauseNext: false, error: null, createdAt: now, updatedAt: now, ...more,
    });
    this.log(threadId, "app", "task", task.id);
    this.enqueue(task.id);
    return task;
  }

  private inheriting = new Map<string, Promise<{ task: Task; made: boolean }>>();

  /** Apa aja yang bakal kebawa kalau task ini dilanjutin. Cuma baca. */
  heritage(id: string): Promise<Heritage> {
    const t = this.store.task(id);
    if (!t) throw new BadAction("Task-nya nggak ketemu.");
    return inherit(t, { store: this.store, access: this.access, runner: this.runner, backups: this.backups });
  }

  /**
   * Task baru yang nerusin task yang udah ditutup. Task lamanya nggak diubah. Persetujuan brief dan semua izin
   * mulai dari nol, jadi nggak ada yang jalan sebelum owner nyetujuin brief barunya.
   */
  continueAs(id: string, rawNote = "", images: string[] = []): Promise<{ task: Task; made: boolean }> {
    const t = this.need(id, ["cancelled", "done"]);
    // Klik dua kali atau dua permintaan barengan tetap jadi satu task.
    const busy = this.inheriting.get(id);
    if (busy) return busy;
    const open = successor(this.store.tasks(), id);
    if (open) return Promise.resolve({ task: open, made: false });
    const job = (async () => {
      const parent = await this.heritage(id);
      const note = rawNote.trim();
      const home = this.store.thread(t.threadId);
      const threadId = home && !home.deletedAt && !home.role ? home.id : (this.store.get<string>("main") ?? t.threadId);
      const request = `${note ? `${note}\n\n` : ""}${t.state === "done" ? "Kembangin lebih lanjut" : "Lanjutin"} task "${t.title}". Permintaan awalnya:\n\n${t.request}`;
      const task = this.create(threadId, request, unique([...images, ...t.images]), { parent, title: `Lanjutan: ${t.title}`.slice(0, 60) });
      this.log(task.id, "app", "message", `Lanjutan dari "${t.title}" (${t.id}). ${parent.passed.filter((p) => p.ok).length} kriteria lulus masih cocok buktinya, ${parent.passed.filter((p) => !p.ok).length} harus diuji ulang.`);
      this.log(t.id, "app", "message", `Dilanjutin sebagai task baru ${task.id}. Task ini tetap ${t.state === "done" ? "selesai" : "dibatalkan"}.`);
      return { task, made: true };
    })().finally(() => this.inheriting.delete(id));
    this.inheriting.set(id, job);
    return job;
  }

  /** Disisihin dari antrean keputusan. Statusnya tetap, jadi ini bukan persetujuan dan bukan pembatalan. */
  archive(id: string, on: boolean) {
    const t = this.store.task(id);
    if (!t) throw new BadAction("Task-nya nggak ketemu.");
    if (on && (RUNNING.includes(t.state) || this.active?.taskId === id || this.queue.includes(id))) throw new BadAction("Task ini masih jalan atau antre. Jeda atau hentiin dulu, baru diarsipin.");
    if (on && t.state === "reconcile") throw new BadAction("Ada aksi yang hasilnya belum pasti. Cek dulu, baru diarsipin.");
    if (!!t.archivedAt === on) return;
    this.log(id, "lu", "message", on ? "Task diarsipin. Statusnya nggak berubah, belum disetujui dan belum dibatalin." : "Task dibalikin dari arsip.");
    this.move(t, { archivedAt: on ? Date.now() : null });
  }

  /** Cek lagi yang bikin task ketahan. `clear` cuma kalau app bisa mastiin sendiri kendalanya udah beres. */
  async recheck(id: string): Promise<{ clear: boolean; text: string }> {
    const t = this.need(id, ["held", "failed"]);
    const stage = t.stages.find((s) => s.id === t.block?.stage) ?? t.stages.find((s) => s.status === "blocked") ?? t.stages.find((s) => s.status === "pending");
    const role = stage && this.roles.get(stage.role);
    if (!stage || !role) return { clear: t.state === "failed", text: "Kendala terakhirnya bukan di alat, jadi bisa langsung dicoba lagi." };
    const pre = await this.preflights.check(t, stage, role, await this.connection(role));
    this.move(this.store.task(id)!, { preflight: { ...t.preflight, [stage.id]: pre } });
    const gone = lacking(pre);
    if (gone.length) return { clear: false, text: `Masih ketahan: ${gone.map((r) => `${r.label}: ${r.note || "belum ada"}`).join(" ")}` };
    const sure = !t.block || ["preflight", "provider"].includes(t.block.cause);
    return { clear: sure, text: sure ? "Yang tadi bikin ketahan udah beres." : `Yang bisa dicek app udah siap. Kendala terakhirnya: ${t.block!.what} App nggak bisa mastiin itu udah beres sebelum dicoba.` };
  }

  approveBrief(id: string, version: number) {
    const t = this.need(id, ["brief_ready"]);
    if (t.briefVersion !== version) throw new BadAction("Brief-nya udah berubah. Cek versi terbarunya dulu.");
    this.say(t, "lu", `Brief v${version} disetujui.`);
    const briefs = t.briefs.map((b) => (b.version === version ? { ...b, approvedAt: Date.now() } : b));
    this.move(t, { state: "working", briefs, note: null });
    this.enqueue(id);
  }

  /** "partial" nerima yang udah ada dan nahan tahap sisanya. */
  accept(id: string, kind: "full" | "partial") {
    const t = this.need(id, ["result_ready"]);
    const left = t.stages.filter((s) => s.status === "pending");
    if (kind === "full" && left.length) throw new BadAction(`Masih ada tahap yang belum jalan: ${left.map((s) => s.title).join(", ")}.`);
    const open = t.brief!.criteria.filter((c) => !["pass", "na"].includes(t.checks[c.id]?.status ?? "untested"));
    const text = [
      kind === "full" ? `Hasil "${t.title}" diterima (brief v${t.briefVersion}).` : `Desain "${t.title}" diterima (brief v${t.briefVersion}). Integrasi ditahan.`,
      left.length && `Tahap yang ditahan: ${left.map((s) => s.title).join(", ")}.`,
      open.length && `Catatan: ${open.map((c) => `${c.text} (${t.checks[c.id]?.status === "fail" ? "gagal" : "belum diuji"})`).join("; ")}.`,
    ].filter(Boolean).join(" ");
    this.say(t, "lu", text);
    this.lock(t.threadId, { text, source: "Keputusan owner", project: false, taskId: id });
    const stages = t.stages.map((s) => ({ ...s, status: s.status === "pending" ? ("held" as const) : ("done" as const) }));
    const done = this.move(t, { state: kind === "full" ? "done" : "held", stages, decision: { kind, text, at: Date.now() }, error: null });
    this.hooks.accepted?.(done);
  }

  /** `who`: "auto" berarti ChatGPT yang nentuin siapa yang benerin. */
  revise(id: string, rawNote: string, who = "auto", images: string[] = []) {
    const t = this.withImages(this.need(id, ["brief_ready", "result_ready", "held"]), images);
    const note = rawNote.trim();
    if (!note) throw new BadAction("Tulis dulu apa yang mau diubah.");
    if (t.state === "brief_ready" || t.state === "held" || who === COORDINATOR) {
      this.say(t, "lu", note);
      // Yang ditahan dibuka lagi lewat brief turunan, bukan langsung lanjut dieksekusi.
      this.move(t, { state: "briefing", note, decision: null, error: null });
    } else if (who === "auto") {
      this.say(t, "lu", note);
      this.move(t, { state: "reviewing", note, ownerNotes: [...t.ownerNotes, note] });
    } else {
      const stage = t.stages.findLast((s) => s.role === who && s.status !== "pending");
      if (!stage) throw new BadAction("Peran itu belum ngerjain apa-apa di task ini.");
      this.say(t, "lu", note, this.meta(t, "correction", "lu", who, who, stage, { status: "sent" }));
      this.move(t, { state: "working", ownerNotes: [...t.ownerNotes, note], ...this.redo(t, [{ stage: stage.id, kind: "fix", instruction: note }]) });
    }
    this.enqueue(id);
  }

  /** Owner ngecek sendiri kriteria yang nggak bisa dibuktiin AI. */
  attest(id: string, criterion: string, status: CheckStatus, note: string) {
    const t = this.need(id, ["result_ready", "held", "done"]);
    const c = t.brief?.criteria.find((x) => x.id === criterion);
    if (!c) throw new BadAction("Kriterianya nggak ketemu.");
    this.log(id, "lu", "tool", `${c.text}: ${status === "pass" ? "lulus" : status === "fail" ? "gagal" : "belum diuji"} menurut owner`);
    this.move(t, { checks: { ...t.checks, [criterion]: { criterion, status, note: note.trim() || "Dicek langsung sama owner.", by: "lu", at: Date.now() } } });
  }

  stop(id: string) {
    const t = this.need(id, RUNNING);
    this.queue = this.queue.filter((q) => q !== id);
    this.move(t, { state: "stopped", resumeState: t.state, stages: interrupted(t.stages), pauseNext: false, paused: false, error: null });
    if (this.active?.taskId === id) this.active.abort.abort();
    else void this.checkpoint(id);
    this.log(id, "app", "message", "Task dihentiin.");
  }

  /** Catatan owner buat task yang lagi jalan. Kepakai mulai langkah berikutnya, dan ikut dicek waktu review. */
  note(id: string, text: string, role: string, images: string[] = []) {
    const t = this.withImages(this.need(id, [...RUNNING, "stopped", "failed", "brief_ready", "result_ready", "held"]), images);
    if (!text.trim()) throw new BadAction("Catatannya masih kosong.");
    this.log(id, "lu", "message", text.trim(), this.meta(t, "note", "lu", COORDINATOR, role, null, { status: "delivered" }));
    this.move(t, { ownerNotes: [...t.ownerNotes, text.trim()] });
  }

  /** Perubahan scope selalu lewat brief baru yang disetujui owner. Langkah yang lagi jalan diselesaiin dulu. */
  rescope(id: string, text: string, role: string, images: string[] = []) {
    const t = this.withImages(this.need(id, [...RUNNING, "stopped", "failed", "brief_ready", "result_ready", "held"]), images);
    if (!text.trim()) throw new BadAction("Tulis dulu apa yang berubah.");
    this.log(id, "lu", "message", text.trim(), this.meta(t, "scope", "lu", COORDINATOR, role, null, { status: "sent" }));
    if (RUNNING.includes(t.state) && this.active?.taskId === id) return void this.move(t, { scope: [t.scope, text.trim()].filter(Boolean).join("\n\n") });
    this.move(t, { state: "briefing", note: text.trim(), scope: null, decision: null, error: null, resumeState: null });
    this.enqueue(id);
  }

  /** Berhenti setelah tahap sekarang selesai, bukan di tengah jalan. */
  pause(id: string, on: boolean) {
    const t = this.need(id, RUNNING);
    if (!on || this.active?.taskId === id) return void this.move(t, { pauseNext: on });
    // Belum ada prosesnya, jadi bisa langsung dijeda.
    this.queue = this.queue.filter((q) => q !== id);
    this.paused(t);
  }

  private paused(t: Task) {
    this.move(t, { state: "stopped", resumeState: t.state, pauseNext: false, paused: true, error: null });
    this.log(t.id, "app", "message", "Dijeda. Nggak ada proses yang masih jalan.");
    void this.checkpoint(t.id);
  }

  /** Catat hash file kerjaan, supaya waktu dilanjutin ketahuan kalau ada yang berubah. */
  private async checkpoint(id: string) {
    const t = this.store.task(id)!;
    const paths = [...new Set([...t.artifacts.map((a) => `${this.access.work}/${a.name}`), ...this.store.written(id)])].slice(0, 400);
    const files = await Promise.all(paths.map(async (path) => ({ path, hash: await sha256(path).catch(() => null) })));
    this.move(this.store.task(id)!, { checkpoint: { at: Date.now(), stage: t.stages.find((s) => s.status === "pending")?.id ?? null, files: files.filter((f) => f.hash) } });
  }

  /** File yang berubah sejak dijeda. Yang ngerjain dikasih tahu, supaya nggak nimpa. */
  private async drift(t: Task): Promise<string[]> {
    const out: string[] = [];
    for (const f of t.checkpoint?.files ?? []) {
      const now = await sha256(f.path).catch(() => null);
      if (now !== f.hash) out.push(`${short(f.path)} ${now ? "berubah" : "hilang"}`);
    }
    return out;
  }

  /** Owner minta bukti tambahan. Nggak bikin versi baru dan nggak makan jatah revisi. */
  evidence(id: string, stageId: string, note: string, images: string[] = []) {
    const t = this.withImages(this.need(id, ["result_ready", "held"]), images);
    const stage = t.stages.find((s) => s.id === stageId && s.report);
    if (!stage) throw new BadAction("Tahap itu belum punya hasil.");
    if (!note.trim()) throw new BadAction("Tulis bukti apa yang kurang.");
    this.log(t.id, "lu", "message", note.trim(), this.meta(t, "correction", "lu", stage.role, stage.role, stage, { status: "sent" }));
    this.move(t, { state: "working", block: null, decision: null, error: null, ...this.redo(t, [{ stage: stageId, kind: "evidence", instruction: note.trim() }]) });
    this.enqueue(id);
  }

  /** Pindahin tahap yang belum jadi ke peran lain yang alatnya cukup. */
  reassign(id: string, stageId: string, roleId: string) {
    const t = this.need(id, ["held", "failed", "stopped", "result_ready"]);
    const stage = t.stages.find((s) => s.id === stageId);
    const role = this.roles.get(roleId);
    if (!stage || stage.status === "done") throw new BadAction("Tahap itu nggak bisa dipindahin.");
    if (!role?.via) throw new BadAction("Peran itu belum nyambung.");
    const lacks = stage.tools.filter((c) => !role.can.includes(c));
    if (lacks.length) throw new BadAction(`${role.name} nggak punya ${lacks.map((c) => TOOL_NAMES[c]).join(", ")}.`);
    this.log(id, "app", "message", `Tahap ${stage.title} dipindahin ke ${role.name}.`);
    this.move(t, { block: null, stages: t.stages.map((s) => (s.id === stageId ? { ...s, role: roleId, session: null } : s)) });
  }

  /** Usulan pemulihan. Cuma baca. */
  async recovery(id: string) {
    const t = this.store.task(id);
    if (!t) throw new BadAction("Task-nya nggak ketemu.");
    const next = t.stages.find((s) => s.status !== "done");
    const role = next && this.roles.get(next.role);
    // Yang dicek kondisi seandainya alat tesnya dikasih, supaya kelihatan apa lagi yang kurang.
    const pre = next && role ? await this.preflights.check(t, { ...next, tools: next.tools.includes("files") ? [...new Set([...next.tools, "run" as const])] : next.tools }, role, await this.connection(role)) : null;
    const out = recovery(t, this.store.runs(id, 200), this.store.backups(id), pre, MAX_AUTO_REVISIONS);
    const files = [...new Set([...t.artifacts.filter((a) => a.kind === "file").map((a) => `${this.access.work}/${a.name}`), ...this.store.written(id)])].filter((p) => existsSync(p) && !p.includes(`/tasks/${id}/`));
    const refs = referencePaths(t.brief?.references ?? []).filter((p) => existsSync(p) && this.access.check({ role: next?.role ?? COORDINATOR, can: [], op: "read", path: p, taskId: id }).verdict === "allow");
    return { ...out, backup: { ...out.backup, paths: [...new Set([...files, ...refs])] } };
  }

  /** Yang disetujui owner dari usulan pemulihan. Task-nya tetap berhenti sampai owner ngelanjutin. */
  recoverBudget(id: string, rounds: number, allowRun: string[], reason: string) {
    const t = this.need(id, ["result_ready", "held", "stopped", "failed"]);
    if (rounds < 0 || rounds > t.round) throw new BadAction("Jatah yang dibalikin lebih banyak dari yang kepakai.");
    const stages = t.stages.map((s) => (allowRun.includes(s.id) && s.status !== "done" && s.tools.includes("files") && this.roles.get(s.role)?.can.includes("run") ? { ...s, tools: [...new Set([...s.tools, "run" as const])] } : s));
    const added = stages.filter((s, i) => s.tools.length !== t.stages[i]!.tools.length);
    if (!rounds && !added.length) throw new BadAction("Nggak ada yang dipulihin.");
    const parts = [rounds && `jatah revisi dibalikin ${rounds}, dari ${t.round} kepakai jadi ${t.round - rounds}`, added.length && `tes lokal dibuka buat ${added.map((s) => s.title).join(", ")}`].filter(Boolean).join("; ");
    this.log(id, "lu", "message", `Pemulihan disetujui: ${parts}. Alasan: ${reason}`);
    this.move(t, { stages, round: t.round - rounds, ...(rounds && { budget: [...(t.budget ?? []), { at: Date.now(), from: t.round, to: t.round - rounds, reason }] }) });
  }

  cancel(id: string) {
    const t = this.need(id, ["brief_ready", "result_ready", "held", "stopped", "failed"]);
    if (this.active?.taskId === id) throw new BadAction("Prosesnya masih berhenti. Tunggu sebentar.");
    this.queue = this.queue.filter((q) => q !== id);
    this.ledger.sweep(id, "Task-nya dibatalin.");
    this.say(t, "lu", `Task "${t.title}" dibatalin.`);
    this.move(t, { state: "cancelled", resumeState: null, scope: null });
  }

  resume(id: string) {
    const t = this.need(id, ["stopped", "failed", "held"]);
    if (this.active?.taskId === id) throw new BadAction("Prosesnya masih berhenti. Tunggu sebentar.");
    if (t.state === "held" && !t.stages.some((s) => s.status === "blocked")) throw new BadAction("Task ini ditahan sama lu. Minta revisi buat ngebuka brief baru.");
    const stages = t.stages.map((s) => (s.status === "blocked" ? { ...s, status: "pending" as const } : s));
    this.move(t, { state: t.resumeState ?? (t.brief ? "working" : "briefing"), resumeState: null, stages, error: null, paused: false });
    this.enqueue(id);
  }

  reconcile(actionId: string, happened: boolean) {
    const a = this.ledger.reconcile(actionId, happened);
    const t = this.store.task(a.taskId)!;
    const fact = `Owner udah ngecek aksi "${a.claim?.summary ?? a.tool}": ${happened ? "udah jalan, jangan diulang" : "nggak jalan"}.`;
    const stages = t.stages.map((s) => (s.id === a.stage ? { ...s, note: [s.note, fact].filter(Boolean).join("\n") } : s));
    const more = this.store.actions(t.id).some((x) => x.status === "unknown");
    // Lanjutnya tetap nunggu owner, soalnya kondisi game-nya barusan sempat nggak pasti.
    this.move(t, more ? { stages } : { stages, state: "stopped", error: null });
  }

  async decide(actionId: string, hash: string, allow: boolean, note?: string, choice?: Choice) {
    const said = await this.ledger.decide(actionId, hash, allow, note, choice);
    if (!said) return;
    const t = this.store.task(this.store.actions().find((a) => a.id === actionId)!.taskId)!;
    const { role, stage } = this.store.actions(t.id).find((a) => a.id === actionId)!;
    this.log(t.id, "lu", "message", said, this.meta(t, "note", "lu", role, role, t.stages.find((s) => s.id === stage) ?? null));
    // Ikut dicatat sebagai perubahan dari owner, supaya review berikutnya tahu.
    this.move(t, { ownerNotes: [...t.ownerNotes, said] });
  }

  lock(threadId: string | null, d: Pick<Decision, "text" | "source" | "project"> & { taskId?: string; status?: Decision["status"]; replaces?: string | null; reason?: string | null; topic?: string | null }): Decision {
    const now = Date.now();
    const status = d.status ?? "locked";
    const old = d.replaces ? this.store.decision(d.replaces) : undefined;
    const made = this.store.saveDecision({
      id: randomUUID().slice(0, 8), threadId, topic: d.topic ?? (threadId ? this.store.thread(threadId)?.topic : null) ?? null, taskId: d.taskId ?? null, text: d.text, source: d.source,
      project: d.project, status, at: now, decidedAt: status === "locked" ? now : null, replaces: old?.id ?? null, reason: d.reason ?? null,
    });
    if (status === "locked") this.replace(made);
    return made;
  }

  /** Owner ngunci atau ngelepas keputusan. Yang digantiin baru lepas waktu penggantinya beneran dikunci. */
  settle(id: string, status: "locked" | "released") {
    const d = this.store.decision(id);
    if (!d) throw new BadAction("Keputusannya nggak ketemu.");
    const next = this.store.saveDecision({ ...d, status, decidedAt: Date.now(), ...(status === "locked" && { replacedBy: null }) });
    if (status === "locked") this.replace(next);
  }

  private replace(d: Decision) {
    const old = d.replaces ? this.store.decision(d.replaces) : undefined;
    if (old?.status === "locked") this.store.saveDecision({ ...old, status: "released", replacedBy: d.id, decidedAt: Date.now() });
  }

  /** Memory yang relevan buat langkah ini. Kalau gagal diambil, kerjaan tetap jalan dan kegagalannya kecatat. */
  private async recall(input: Omit<RecallInput, "threadId" | "taskId">, t: Task): Promise<string> {
    if (!this.memory) return "";
    try {
      return (await this.memory.recall({ ...input, threadId: t.threadId, taskId: t.id }))?.text ?? "";
    } catch (e) {
      this.log(t.id, "app", "error", `Memory proyek nggak kebaca: ${e instanceof Error ? e.message : e}`);
      return "";
    }
  }

  shutdown() {
    this.queue = [];
    this.active?.abort.abort();
  }

  private need(id: string, states: State[]): Task {
    const t = this.store.task(id);
    if (!t) throw new BadAction("Task-nya nggak ketemu.");
    if (!states.includes(t.state)) throw new BadAction(`"${t.title}" sekarang ${STATE_LABEL[t.state].toLowerCase()}. ${nextStep(t).say}`);
    return t;
  }

  /** Gambar baru dari owner nempel ke task, dan dikirim ke tiap sesi yang belum pernah lihat. */
  private withImages(t: Task, images: string[]): Task {
    const fresh = images.filter((n) => !t.images.includes(n));
    if (!fresh.length) return t;
    for (const name of fresh) this.log(t.id, "lu", "image", name);
    return this.move(t, { images: [...t.images, ...fresh] });
  }

  private unseen(t: Task, key: string, session: string | null): string[] {
    const s = t.shown?.[key];
    return s && session && s.session === session ? t.images.filter((n) => !s.names.includes(n)) : t.images;
  }

  private saw(id: string, key: string, session: string | null, names: string[]) {
    const t = this.store.task(id)!;
    if (!session || !names.length) return;
    const old = t.shown?.[key];
    this.store.save({ ...t, shown: { ...t.shown, [key]: { session, names: unique([...(old?.session === session ? old.names : []), ...names]) } } });
  }

  private move(task: Task, patch: Partial<Task>): Task {
    const next = this.store.save({ ...task, ...patch });
    this.hooks.saved?.(next);
    this.hooks.changed();
    return next;
  }

  private log(id: string, lane: Lane, kind: TimelineEvent["kind"], text: string, meta?: EventMeta): TimelineEvent {
    const e = this.store.addEvent({ taskId: id, lane, kind, text, meta });
    this.hooks.event(e);
    return e;
  }

  private meta(t: Task, type: MessageType, from: Lane, to: Lane, room: string | null, stage: Pick<Stage, "id" | "attempt"> | null, more: Partial<EventMeta> = {}): EventMeta {
    return {
      room, from, to, type, taskId: t.id, stage: stage?.id ?? null, attempt: stage?.attempt ?? null, topic: this.store.thread(t.threadId)?.topic ?? null, threadId: t.threadId,
      artifacts: [], status: null, ...more,
    };
  }

  private patch(id: number, patch: Partial<EventMeta>) {
    const e = this.store.patchMeta(id, patch);
    if (e) this.hooks.event(e);
  }

  /** Izin yang baru diminta ikut muncul di chat perannya. Isinya selalu dibaca dari aksi yang sama. */
  asked(a: Action) {
    const t = this.store.task(a.taskId)!;
    this.log(t.id, a.role, "permit", a.id, this.meta(t, "permit", a.role, "lu", a.role, t.stages.find((s) => s.id === a.stage) ?? null));
  }

  /** Tandain satu eksekusi hidup selama `job` belum selesai. */
  private async live<T>(run: Pick<Run, "role" | "taskId" | "stage" | "kind">, job: () => Promise<T>): Promise<T> {
    const now = Date.now();
    this.run = { ...run, since: now, heard: now, what: "" };
    this.hooks.changed();
    try {
      return await job();
    } finally {
      this.run = null;
      this.hooks.changed();
    }
  }

  private heard(what: string) {
    if (!this.run) return;
    this.run = { ...this.run, heard: Date.now(), what: what.split("\n")[0]!.slice(0, 160) || this.run.what };
    if (Date.now() - this.told < 700) return;
    this.told = Date.now();
    this.hooks.changed();
  }

  /** Masuk obrolan dan riwayat task. */
  private say(t: Task, lane: Lane, text: string, meta?: EventMeta) {
    this.log(t.threadId, lane, "message", text);
    this.log(t.id, lane, "message", text, meta);
    const thread = this.store.thread(t.threadId);
    if (thread) this.store.saveThread({ ...thread, updatedAt: Date.now() });
  }

  private enqueue(id: string) {
    if (!this.queue.includes(id)) this.queue.push(id);
    const t = this.store.task(id);
    // Yang dikerjain lagi otomatis keluar dari arsip.
    if (t?.archivedAt) this.store.save({ ...t, archivedAt: null });
    this.hooks.changed();
    void this.drain();
  }

  private async drain() {
    if (this.active) return;
    const id = this.queue.shift();
    if (!id) return;
    const abort = new AbortController();
    this.active = { taskId: id, abort };
    this.hooks.changed();
    try {
      while (!abort.signal.aborted && ((await this.step(id, abort.signal)) || this.store.task(id)!.scope)) {
        let t = this.store.task(id)!;
        if (this.ledger.close(id)) break;
        if (t.scope && [...RUNNING, "result_ready"].includes(t.state)) t = this.move(t, { state: "briefing", note: t.scope, scope: null });
        if (t.pauseNext && RUNNING.includes(t.state)) {
          this.paused(t);
          break;
        }
      }
    } catch (e) {
      const t = this.store.task(id)!;
      // Kalau dihentiin owner, stop() udah nyimpen state-nya.
      if (!abort.signal.aborted && RUNNING.includes(t.state)) {
        const error = e instanceof Error ? e.message : String(e);
        const at = t.stages.find((s) => s.status === "running") ?? null;
        for (const e of at ? this.store.events(id) : []) if (e.meta?.status === "sent" && e.meta.stage === at!.id) this.patch(e.id, { status: "failed" });
        this.log(id, "app", "error", error, this.meta(t, "blocked", "app", "lu", at?.role ?? COORDINATOR, at));
        // Provider atau koneksi yang gagal itu kendala alat, jadi jatah revisinya nggak kesentuh.
        const block = at && this.blockOf(t, at, "provider", error, "Cek koneksinya, lalu coba lagi langkah ini.");
        this.move(t, { state: "failed", resumeState: t.state, stages: interrupted(t.stages), error, ...(block && { block, techRound: (t.techRound ?? 0) + 1 }) });
        void this.checkpoint(id);
      }
    } finally {
      if (this.ledger.close(id)) {
        const t = this.store.task(id)!;
        this.move(t, { state: "reconcile", resumeState: RUNNING.includes(t.state) ? t.state : (t.resumeState ?? t.state), pauseNext: false });
      }
      if (abort.signal.aborted && this.store.task(id)!.state === "stopped") void this.checkpoint(id);
      this.active = null;
      this.hooks.changed();
      void this.drain();
    }
  }

  /** Jalanin satu langkah. Balikin true kalau langkah berikutnya bisa langsung jalan. */
  private async step(id: string, signal: AbortSignal): Promise<boolean> {
    const t = this.store.task(id)!;
    if (t.state === "briefing") return this.plan(t, signal);
    if (t.state === "working") return this.work(t, signal);
    if (t.state === "reviewing") return this.review(t, signal);
    return false;
  }

  private context(t: Task, stage: Stage | null, role: string, signal: AbortSignal, remember: (id: string) => void): RunContext {
    const worker = stage && role !== COORDINATOR;
    const usageKey = `${role}:${worker ? stage.id : "koordinasi"}`;
    const ids = new Map<string, number>();
    const can = (this.roles.get(role)?.can ?? []).filter((c) => !worker || stage.tools.includes(c));
    const who = { task: t, stage: stage?.id ?? "", role };
    return {
      signal,
      remember,
      detail: (id, text) => {
        const event = ids.get(id);
        const old = event && this.store.event(event)?.meta?.detail;
        if (event && text.trim()) this.patch(event, { detail: redact([old, text].filter(Boolean).join("\n\n")).slice(0, 8_000) });
      },
      sandbox: (programs) => this.access.sandbox(role, t.id, programs),
      explain: (output) => this.access.explain(role, t.id, output),
      file: async (tool, input, wait, id) => {
        const q = pathsOf(tool, input);
        if (!q) return null;
        for (const path of q.paths) {
          const ask = { role, can, op: q.op, path, taskId: t.id };
          let v = this.access.use(ask, tool);
          if (v.verdict === "ask" && !wait) return { ok: false, ask: true, note: v.why };
          if (v.verdict === "ask" && v.how === "folder") {
            const got = await this.ledger.folder(who, v.path, v.level, stage ? `Tahap ${stage.title}` : t.title, signal);
            if (!got.ok) return got;
            v = this.access.use(ask, tool);
          } else if (v.verdict === "ask") {
            const at = v.path;
            const verb = q.op === "read" ? "Baca" : "Ubah";
            const got = await this.ledger.request(who, {
              callId: id ?? randomUUID(), tool, kind: "file", input, claim: { summary: `${verb} ${short(at)}`, adds: [], changes: q.op === "write" ? [short(at)] : [], removes: [], rollback: q.op === "write" ? "Salinan versi yang udah diterima masih disimpan app." : "Cuma baca." },
              flags: [v.why], target: async () => ({ key: canonOr(path), label: short(at) }),
            }, signal);
            if (!got.ok) return got;
            continue;
          }
          if (v.verdict === "allow" && q.op === "write" && worker && existsSync(v.path)) {
            // Salinannya harus jadi dulu. Kalau gagal, file-nya nggak boleh diubah.
            try {
              await this.backups.before(t, stage.id, stage.attempt, v.path);
            } catch (e) {
              return { ok: false, note: `Backup sebelum perubahan gagal, jadi file-nya nggak diubah. ${e instanceof Error ? e.message : e}` };
            }
          }
          if (v.verdict !== "allow") return { ok: false, note: v.verdict === "deny" ? `${WHO[v.by] ?? "Kebijakan Duo Studio"}: ${v.why}` : v.why };
        }
        return { ok: true };
      },
      log: (kind, text, more) => {
        if (signal.aborted) return;
        const e = this.log(t.id, role, kind, text, this.meta(t, kind === "message" || kind === "progress" ? "progress" : "step", role, worker ? COORDINATOR : (stage?.role ?? "lu"), worker ? role : null, stage, { ...(more?.detail && { detail: redact(more.detail).slice(0, 8_000) }) }));
        if (more?.id) ids.set(more.id, e.id);
        if (kind === "message" || kind === "tool") this.heard(text);
        if (kind !== "image" || !stage) return;
        const shot = keepMedia(text, { stage: stage.id, attempt: stage.attempt, source: `Tangkapan ${this.roles.get(role)?.name ?? role}` });
        if (shot) this.attach(t.id, [shot]);
      },
      usage: (u, mode) => {
        const now = this.store.task(t.id)!;
        const old = now.usage[usageKey];
        const next: Usage = mode === "set" || !old ? u : { input: old.input + u.input, output: old.output + u.output, cost: u.cost ?? old.cost };
        this.store.save({ ...now, usage: { ...now.usage, [usageKey]: next } });
      },
      ...(worker && this.tools(t, stage, role, can, signal)),
      act: (req) => (worker ? this.ledger.request({ task: this.store.task(t.id)!, stage: stage.id, role }, req, signal) : Promise.resolve({ ok: false })),
      done: (callId, ok, result) => this.ledger.finish(callId, ok, result),
    };
  }

  /** Local Runner dan laporan kendala. Cuma ada buat worker yang lagi ngerjain tahap. */
  private tools(t: Task, stage: Stage, role: string, can: Role["can"], signal: AbortSignal): Pick<RunContext, "operate" | "stuck"> {
    const seen = new Map<string, number>();
    return {
      stuck: (what, need) => void this.stuckNow.set(t.id, { what, need }),
      operate: async (input) => {
        const r = await this.runner.operate(input, {
          task: this.store.task(t.id)!, stage, role: { ...this.roles.get(role)!, can }, signal,
          open: async (path, op) => (await this.context(t, stage, role, signal, () => {}).file(op === "read" ? "Read" : "Write", { file_path: path }, true)) ?? { ok: false },
          ask: (ask) => this.ledger.script({ task: this.store.task(t.id)!, stage: stage.id, role }, ask, signal),
          log: (x) => this.logRun(t, stage, x, seen),
          keep: (path, source) => {
            const a = keep(path, { name: path.slice(this.access.work.length + 1), stage: stage.id, attempt: stage.attempt, source });
            if (a) this.attach(t.id, [a]);
          },
        });
        return runText(r);
      },
    };
  }

  private stuckNow = new Map<string, { what: string; need: string }>();

  /** Satu eksekusi satu event. Perubahannya dikirim ke event yang sama. */
  private logRun(t: Task, stage: Stage, r: RunRecord, seen: Map<string, number>) {
    const old = seen.get(r.id);
    if (old) return this.hooks.event(this.store.event(old)!);
    seen.set(r.id, this.log(t.id, r.role, "run", r.id, this.meta(t, "step", r.role, COORDINATOR, r.role, stage)).id);
    this.heard(`Jalanin ${r.title}`);
  }

  private blockOf(t: Task, stage: Pick<Stage, "id" | "role" | "tools" | "title">, cause: string, what: string, need: string): NonNullable<Task["block"]> {
    const key = createHash("sha256").update(JSON.stringify([stage.id, cause, what])).digest("hex").slice(0, 16);
    const plan = t.stages.find((s) => s.id === stage.id)!;
    const ready = (r: Role) => this.store.get<{ state: string }>(`role:${r.id}`)?.state !== "unavailable";
    return { kind: "technical", stage: stage.id, cause, what, need, key, count: t.block?.key === key ? t.block.count + 1 : 1, others: alternatives(plan, this.roles.all(), ready), at: Date.now() };
  }

  /** Tahan tahap karena alatnya. Percobaannya nggak dihitung, dan jatah revisi nggak berkurang. */
  private blockStage(t: Task, stage: Stage, cause: string, what: string, need: string, attempt: number) {
    const block = this.blockOf(t, stage, cause, what, need);
    this.log(t.id, "app", "error", `${stage.title} ketahan karena alatnya, bukan hasil kerjanya. ${what} ${need}`.trim(), this.meta(t, "blocked", "app", "lu", stage.role, stage));
    this.patchStage(t.id, stage.id, { status: "blocked", attempt }, { state: "held", resumeState: "working", error: what, block, techRound: (this.store.task(t.id)!.techRound ?? 0) + 1 });
    void this.checkpoint(t.id);
  }

  private async connection(role: Role) {
    const why = await this.unavailable(role, role.id);
    return { ok: !why, note: why ?? "" };
  }

  private attach(id: string, items: Artifact[]) {
    const t = this.store.task(id)!;
    const isNew = (a: Artifact) => !t.artifacts.some((x) => x.hash === a.hash && x.stage === a.stage && x.attempt === a.attempt);
    const seen = new Set<string>();
    const add = items.filter((a) => isNew(a) && !seen.has(a.hash) && seen.add(a.hash));
    if (add.length) this.move(t, { artifacts: [...t.artifacts, ...add] });
  }

  private patchStage(id: string, stage: string, patch: Partial<Stage>, more: Partial<Task> = {}) {
    const t = this.store.task(id)!;
    return this.move(t, { stages: t.stages.map((s) => (s.id === stage ? { ...s, ...patch } : s)), ...more });
  }

  private async plan(start: Task, signal: AbortSignal): Promise<boolean> {
    let t = start;
    const roles = this.roles.all();
    // Dicocokin lagi sekarang, soalnya file bisa berubah selama nunggu antrean atau revisi brief.
    const parent = t.parent && this.store.task(t.parent.taskId) ? await this.heritage(t.parent.taskId) : (t.parent ?? null);
    signal.throwIfAborted();
    if (parent) t = this.move(this.store.task(t.id)!, { parent });
    const carried = parent?.passed.filter((p) => p.ok) ?? [];
    const ctx = this.context(t, null, COORDINATOR, signal, (coordinatorSession) => void this.store.save({ ...this.store.task(t.id)!, coordinatorSession }));
    const accepted = t.stages.filter((s) => s.status === "done").map((s) => `- ${s.title}: ${s.report?.slice(0, 1_500) ?? ""}`).join("\n");
    const request = t.note
      ? `Owner minta brief-nya diubah:\n\n${t.note}\n\nTulis ulang brief dan tahapnya secara lengkap.${accepted ? `\n\nTahap yang udah selesai, jangan dikerjain ulang kecuali diminta:\n${accepted}` : ""}`
      : t.request;
    const hint = [this.store.thread(t.threadId)?.topic, t.request].filter(Boolean).join(" ");
    const memory = await this.recall({ role: COORDINATOR, query: `${request} ${t.brief?.title ?? ""}`.slice(0, 2_000), hint, session: t.coordinatorSession }, t);
    signal.throwIfAborted();
    const matrix = await this.preflights.matrix(roles, (r) => {
      const s = this.store.get<{ state: string; note: string }>(`role:${r.id}`);
      return !r.via ? "belum punya konektor" : s?.state === "unavailable" ? s.note : null;
    });
    signal.throwIfAborted();
    const context = `Peran yang tersedia:\n${this.roster(roles)}\n\nKemampuan yang barusan dicek app:\n${matrix}\n\nKeputusan yang dikunci owner:\n${decisionList(locked(this.store, t.threadId))}${memory && `\n\n${memory}\n\nMasukin fakta yang dibutuhin worker ke context_summary dan references, lengkap dengan nama sumbernya.`}${parent ? `\n\n### Yang dibawa dari task sebelumnya\n\n${heritageText(parent)}\n\nAturan lanjutan: jangan ulang kerjaan yang buktinya masih cocok. Masukin lagi kriteria yang udah lulus dengan id dan teks yang sama persis, dan jangan dimasukin ke tahap mana pun. Yang harus diuji ulang dan yang belum lulus masuk ke tahap baru. Tulis path file lama yang dipakai di references.` : ""}`;
    const chatSession = this.store.get<{ session: string | null }>(`chat:${t.threadId}:${COORDINATOR}`)?.session ?? null;

    let problems: string[] = [];
    for (let i = 0; i < 2; i++) {
      const images = i ? [] : this.unseen(t, COORDINATOR, t.coordinatorSession);
      const raw = await this.live({ role: COORDINATOR, taskId: t.id, stage: null, kind: "plan" }, () => this.agents.coordinator.plan(this.store.task(t.id)!, { request, context, images, chatSession, problems }, ctx));
      signal.throwIfAborted();
      this.saw(t.id, COORDINATOR, this.store.task(t.id)!.coordinatorSession, images);
      const checked = checkPlan(raw, roles, carried);
      problems = checked.problems;
      for (const s of checked.brief.stages) {
        for (const op of s.runs ?? []) {
          const r = await this.runner.opReady(op);
          if (!r.ok) problems.push(`Tahap ${s.id} butuh tes ${op}, tapi ${r.note} Cari cara lain yang sah, atau tulis kriterianya buat dicek di Studio.`);
        }
        const gone = s.runs?.includes("python") ? await this.runner.missingPackages(s.packages ?? []) : [];
        if (gone.length) problems.push(`Tahap ${s.id} butuh paket Python ${gone.join(", ")} yang nggak ada. Pakai pustaka bawaan.`);
      }
      if (problems.length) {
        this.log(t.id, "app", "tool", `Rencana ditolak app: ${problems.join(" ")}`);
        continue;
      }
      const { brief } = checked;
      const now = this.store.task(t.id)!;
      const version = now.briefVersion + 1;
      this.log(t.id, COORDINATOR, "message", `Brief v${version}: ${brief.goal}`, this.meta(now, "brief", COORDINATOR, "lu", null, null));
      this.move(now, {
        state: "brief_ready", title: brief.title, brief, briefVersion: version, briefs: [...now.briefs, { version, brief, at: Date.now(), approvedAt: null }],
        stages: brief.stages.map((s) => ({ ...s, status: "pending", attempt: 0, report: null, note: null, session: null })),
        checks: Object.fromEntries(brief.criteria.flatMap((c) => {
          const old = carried.find((p) => p.id === c.id && sameText(p.text, c.text));
          return old && !brief.stages.some((s) => s.criteria.includes(c.id)) ? [[c.id, { criterion: c.id, status: "pass" as const, note: `Dibawa dari "${parent!.title}", buktinya masih cocok. ${old.note}`.trim(), by: old.by, at: parent!.at, from: parent!.taskId }]] : [];
        })),
        artifacts: now.artifacts.map((a) => ({ ...a, stage: `v${now.briefVersion}/${a.stage}` })), reviews: now.reviews.map((r) => ({ ...r, stage: `v${now.briefVersion}/${r.stage}` })),
        round: 0, evidenceRound: 0, techRound: 0, block: null, preflight: {}, proofs: {}, note: null,
      });
      return false;
    }
    throw new Error(`Rencana dari ChatGPT nggak bisa dijalanin. ${problems.join(" ")}`);
  }

  roster(roles: Role[]): string {
    return roles.map((r) => {
      const status = this.store.get<{ state: string; note: string }>(`role:${r.id}`);
      const via = !r.via ? "BELUM NYAMBUNG" : status?.state === "unavailable" ? `NGGAK NYAMBUNG: ${status.note}` : `lewat ${r.via}`;
      return `- ${r.id}: ${r.name}, ${r.title}. ${r.about} Alat: ${r.can.map((c) => `${c} (${TOOL_NAMES[c]})`).join(", ") || "nggak ada"}. ${via}.`;
    }).join("\n");
  }

  private async work(start: Task, signal: AbortSignal): Promise<boolean> {
    let t = start;
    const plan = t.stages.find((s) => s.status === "pending");
    if (!plan) {
      this.move(t, { state: "result_ready" });
      return false;
    }
    const role = this.roles.get(plan.role);
    const why = await this.unavailable(role, plan.role);
    signal.throwIfAborted();
    const stage: Stage = { ...plan, status: "running", attempt: plan.attempt + 1 };
    if (why || !role) {
      const text = handoff(this.store, t, stage, role ?? { ...this.roles.coordinator(), name: plan.role, title: "peran yang belum ada" });
      saveHandoff(t, stage, text);
      this.log(t.id, "app", "error", `${plan.title} ditahan. ${why} Paket serah terimanya ada di ${handoffPath(t, stage)}.`, this.meta(t, "blocked", "app", "lu", plan.role, stage));
      this.patchStage(t.id, plan.id, { status: "blocked" }, { state: "held", resumeState: "working", error: `${why} Paket serah terimanya udah disiapin di ${handoffPath(t, stage)}.` });
      return false;
    }
    if (t.parent && t.stages.every((s) => !s.attempt)) t = await this.recheckCarried(t);
    signal.throwIfAborted();
    // Dicek sebelum model dipanggil, jadi tahap yang pasti gagal nggak makan token atau jatah revisi.
    const pre = await this.preflights.check(t, plan, role, { ok: true, note: "" });
    signal.throwIfAborted();
    this.move(this.store.task(t.id)!, { preflight: { ...this.store.task(t.id)!.preflight, [plan.id]: pre } });
    const gone = lacking(pre);
    if (gone.length) {
      this.blockStage(t, stage, "preflight", gone.map((r) => `${r.label}: ${r.note || "belum ada"}`).join(" "), "Beresin yang kurang, atau pindahin tahapnya ke peran lain.", plan.attempt);
      return false;
    }
    const moved = await this.drift(t);
    if (moved.length) {
      stage.note = [stage.note, `File ini berubah sejak task berhenti, jadi baca dulu versi terbarunya sebelum ngubah: ${moved.slice(0, 20).join("; ")}.`].filter(Boolean).join("\n\n");
      this.log(t.id, "app", "message", `Berubah sejak berhenti: ${moved.slice(0, 8).join("; ")}${moved.length > 8 ? `, dan ${moved.length - 8} lagi` : ""}.`);
    }
    this.stuckNow.delete(t.id);
    const began = Date.now();
    this.patchStage(t.id, plan.id, { status: "running", attempt: stage.attempt }, { checkpoint: null });
    const query = [t.title, t.request, t.brief!.goal, stage.title, stage.note].filter(Boolean).join("\n").slice(0, 2_000);
    const memory = await this.recall({ role: role.id, query, hint: this.store.thread(t.threadId)?.topic ?? "", session: stage.session }, t);
    signal.throwIfAborted();
    const images = this.unseen(t, stage.id, stage.session);
    const prompt = handoff(this.store, this.store.task(t.id)!, stage, role, memory, preflightText(pre), images.length);
    saveHandoff(t, stage, prompt);
    // Koreksi yang barusan ditulis ChatGPT itu sendiri penugasannya, jadi nggak perlu pesan kedua.
    const sent = this.store.events(t.id).findLast((e) => e.meta?.stage === stage.id && e.meta.to === role.id && e.meta.status === "sent")
      ?? this.log(t.id, COORDINATOR, "message", `**${stage.title}**\n\n${stage.note ?? stage.instructions}`, this.meta(t, "assignment", COORDINATOR, role.id, role.id, stage, { status: "sent" }));
    if (images.length) this.patch(sent.id, { images });

    const ctx = this.context(t, stage, role.id, signal, (session) => {
      this.patch(sent.id, { status: "delivered" });
      this.patchStage(t.id, stage.id, { session });
      this.memory?.bind(t.threadId, role.id, session);
    });
    if (role.via === "codex") await this.openReferences(t, stage, role.id, signal);
    const out = await this.live({ role: role.id, taskId: t.id, stage: stage.id, kind: "work" }, () => this.agents.workers[role.via!].work({ task: this.store.task(t.id)!, stage, role, prompt, images }, ctx));
    signal.throwIfAborted();
    this.saw(t.id, stage.id, this.store.task(t.id)!.stages.find((s) => s.id === stage.id)?.session ?? null, images);
    this.attach(t.id, this.collect(out, stage, role));
    const made = this.store.task(t.id)!.artifacts.filter((a) => a.stage === stage.id && a.attempt === stage.attempt).map((a) => a.id);
    const result = this.meta(t, "result", role.id, COORDINATOR, role.id, stage, { artifacts: made, status: "sent" });
    // Pesan penutup worker sering persis sama dengan laporannya. Cukup satu yang ditampilin.
    const last = this.store.events(t.id).findLast((e) => e.lane === role.id && e.kind === "message");
    if (last?.text.trim() === out.report.trim() && last.meta?.attempt === stage.attempt) this.patch(last.id, result);
    else this.log(t.id, role.id, "message", out.report, result);
    const kendala = this.unresolved(t.id, stage, began);
    if (kendala) {
      this.patchStage(t.id, stage.id, { report: out.report });
      this.blockStage(this.store.task(t.id)!, stage, kendala.cause, kendala.what, kendala.need, plan.attempt);
      return false;
    }
    this.patchStage(t.id, stage.id, { status: "review", report: out.report, note: null }, { state: "reviewing", block: null, proofs: await this.proveAll(this.store.task(t.id)!, stage) });
    return true;
  }

  /** File lama bisa berubah antara brief disetujuin dan kerjaan dimulai. Bukti yang udah nggak cocok nggak dihitung lulus lagi. */
  private async recheckCarried(t: Task): Promise<Task> {
    const mine = Object.values(t.checks).filter((c) => c.from && c.status === "pass" && !c.stale);
    if (!mine.length || !this.store.task(t.parent!.taskId)) return t;
    const parent = await this.heritage(t.parent!.taskId);
    const gone = mine.flatMap((c) => {
      const now = parent.passed.find((p) => p.id === c.criterion);
      return now?.ok ? [] : [{ ...c, status: "untested" as const, stale: true, note: `Harus diuji ulang. ${now?.why ?? "Buktinya udah nggak ada."}` }];
    });
    if (!gone.length) return t;
    this.log(t.id, "app", "message", `Sumbernya berubah sejak brief ditulis, jadi ${gone.length} kriteria harus diuji ulang: ${gone.map((c) => c.note.replace("Harus diuji ulang. ", "")).join(" ")}`);
    return this.move(this.store.task(t.id)!, { parent, checks: { ...t.checks, ...Object.fromEntries(gone.map((c) => [c.criterion, c])) } });
  }

  /** Kendala alat yang belum beres waktu worker selesai. Kalau sesudahnya ada tes yang lolos, berarti udah ketemu jalannya. */
  private unresolved(id: string, stage: Stage, began: number): { cause: string; what: string; need: string } | null {
    const runs = this.store.runs(id, 200).filter((r) => r.stage === stage.id && r.attempt === stage.attempt && ["python", "luau", "node", "backup"].includes(r.op) && r.startedAt >= began);
    const last = runs[0];
    const said = this.stuckNow.get(id);
    this.stuckNow.delete(id);
    if (last?.status === "technical") return { cause: last.cause ?? "technical", what: `${last.title}: ${last.reason}`, need: said?.need ?? FIX[last.cause ?? ""] ?? "Cek Pengaturan, Eksekusi lokal." };
    return said ? { cause: "worker", what: said.what, need: said.need } : null;
  }

  private async proveAll(t: Task, stage: Stage): Promise<Record<string, Proof>> {
    const out = { ...t.proofs };
    const facts = { work: this.access.work, runs: this.store.runs(t.id, 200), backups: this.store.backups(t.id) };
    for (const c of criteriaFor(t, stage)) if (c.verify && stage.criteria.includes(c.id)) out[c.id] = await prove(t, stage, c, facts);
    return out;
  }

  /** Sandbox Codex ditentuin sebelum giliran mulai, jadi folder acuannya diminta di depan, sekali per folder. */
  private async openReferences(t: Task, stage: Stage, role: string, signal: AbortSignal) {
    const paths = referencePaths(t.brief?.references ?? []).filter((p) => existsSync(p));
    await Promise.all(paths.slice(0, 20).map(async (path) => {
      const v = this.access.check({ role, can: [], op: "read", path, taskId: t.id });
      if (v.verdict === "ask" && v.how === "folder") await this.ledger.folder({ task: t, stage: stage.id, role }, v.path, "read", `Acuan di brief buat tahap ${stage.title}`, signal);
    }));
    signal.throwIfAborted();
  }

  private async unavailable(role: Role | undefined, id: string): Promise<string | null> {
    if (!role) return `Peran "${id}" udah nggak ada di konfigurasi.`;
    if (!role.via) return `${role.name} belum punya konektor.`;
    const s = await this.agents.workers[role.via].status(role);
    this.store.set(`role:${role.id}`, { ...s, at: Date.now() });
    return s.state === "unavailable" ? `${role.name} nggak nyambung. ${s.note}` : null;
  }

  private collect(out: Outcome, stage: Stage, role: Role): Artifact[] {
    return out.files.flatMap((f) => {
      const rel = f.startsWith(`${WORKSPACE}/`) ? f.slice(WORKSPACE.length + 1) : f;
      const path = `${WORKSPACE}/${rel}`;
      if (!insideWorkspace(path) || !existsSync(path)) throw new Error(`${role.name} bilang udah bikin ${f}, tapi file-nya nggak ada.`);
      const clip = out.clips.find((c) => c.file === f || c.file === rel);
      return keep(path, { name: rel, stage: stage.id, attempt: stage.attempt, source: `File dari ${role.name}`, clip }) ?? [];
    });
  }

  private async review(t: Task, signal: AbortSignal): Promise<boolean> {
    const stage = t.stages.find((s) => s.status === "review") ?? t.stages.findLast((s) => s.status === "done")!;
    const maker = this.roles.get(stage.role);
    const ctx = this.context(t, stage, COORDINATOR, signal, (coordinatorSession) => void this.store.save({ ...this.store.task(t.id)!, coordinatorSession }));
    const byOwner = t.note;
    const memory = await this.recall({ role: COORDINATOR, query: [t.title, t.request, stage.title, byOwner].filter(Boolean).join("\n").slice(0, 2_000), session: t.coordinatorSession }, t);
    signal.throwIfAborted();
    await this.openReferences(t, stage, COORDINATOR, signal);
    for (const e of this.store.events(t.id)) if (e.meta?.type === "result" && e.meta.status === "sent") this.patch(e.id, { status: "delivered" });
    const images = this.unseen(t, COORDINATOR, t.coordinatorSession);
    const raw = await this.live({ role: COORDINATOR, taskId: t.id, stage: stage.id, kind: "review" }, () => this.agents.coordinator.review(t, stage, `${this.reviewPrompt(t, stage, byOwner)}${memory && `\n\n${memory}`}${images.length ? `\n\n${images.length} gambar dari owner ikut dilampirin. Itu acuan, bukan hasil kerja.` : ""}`, ctx, images));
    signal.throwIfAborted();
    this.saw(t.id, COORDINATOR, this.store.task(t.id)!.coordinatorSession, images);
    const now = this.store.task(t.id)!;
    const review: Review = settle(
      now, stage,
      { ...raw, stage: stage.id, attempt: stage.attempt, at: Date.now(), selfReview: maker?.via === this.roles.coordinator().via },
      this.store.actions(t.id),
    );
    const checks = { ...now.checks, ...Object.fromEntries(review.checks.map((c) => [c.criterion, c])) };
    this.log(t.id, COORDINATOR, "message", `${review.headline}\n\n${review.summary}`, this.meta(t, "review", COORDINATOR, stage.role, stage.role, stage, { status: "delivered" }));
    const base = { reviews: [...now.reviews, review], checks, note: null };

    // Yang bermasalah alatnya, jadi ditahan. Ngulang tanpa ngubah kondisinya cuma buang token.
    const tech = review.corrections.find((c) => c.kind === "technical");
    if (tech && byOwner === null) {
      const at = now.stages.find((s) => s.id === tech.stage)!;
      this.move({ ...now, ...base }, {});
      this.blockStage(this.store.task(t.id)!, { ...at, note: tech.instruction }, "review", tech.instruction, "Beresin kendalanya, lalu coba lagi langkah ini.", at.attempt);
      this.patchStage(t.id, at.id, { note: tech.instruction });
      return false;
    }
    const fixes = review.corrections.filter((c) => c.kind === "fix");
    const asks = review.corrections.filter((c) => c.kind === "evidence");
    const canFix = !fixes.length || byOwner !== null || now.round < MAX_AUTO_REVISIONS;
    const canAsk = !asks.length || now.evidenceRound < MAX_EVIDENCE;
    if (review.corrections.length && canFix && (fixes.length || canAsk)) {
      const todo = canAsk ? review.corrections : fixes;
      for (const c of todo) {
        const target = t.stages.find((s) => s.id === c.stage)!;
        this.log(t.id, COORDINATOR, "message", c.instruction, this.meta(t, "correction", COORDINATOR, target.role, target.role, { id: target.id, attempt: target.attempt + (c.kind === "fix" ? 1 : 0) }, { status: "sent" }));
      }
      this.move({ ...now, ...base }, {
        state: "working", ...this.redo({ ...now, ...base }, todo),
        round: now.round + (fixes.length && byOwner === null ? 1 : 0), evidenceRound: now.evidenceRound + (canAsk && asks.length ? 1 : 0),
      });
      return true;
    }
    if (review.verdict === "pass") {
      const stages = now.stages.map((s) => (s.id === stage.id ? { ...s, status: "done" as const } : s));
      const more = stages.some((s) => s.status === "pending");
      this.move({ ...now, ...base }, { stages, state: more ? "working" : "result_ready" });
      return more;
    }
    this.move({ ...now, ...base }, { state: "result_ready" });
    return false;
  }

  /** Balikin tahap yang dikoreksi dan semua yang bergantung ke situ. Bukti lamanya ditandai basi. */
  private redo(t: Task, corrections: Review["corrections"]): Pick<Task, "stages" | "checks"> {
    const notes = new Map<string, string>();
    const only = new Set<string>();
    const affected = new Set<string>();
    for (const c of corrections) {
      notes.set(c.stage, [notes.get(c.stage), c.instruction].filter(Boolean).join("\n\n"));
      if (c.kind === "evidence" && !corrections.some((x) => x.stage === c.stage && x.kind === "fix")) only.add(c.stage);
      for (const id of c.kind === "evidence" ? [c.stage] : downstream(t.stages, c.stage)) affected.add(id);
    }
    const stages = t.stages.map((s): Stage => {
      if (!affected.has(s.id)) return s;
      const note = notes.get(s.id) ?? (s.report ? "Hasil tahap sebelumnya berubah. Pakai versi barunya dan sesuaikan bagianmu." : null);
      // Nambah bukti nggak bikin versi baru, jadi nomor percobaannya tetap.
      return { ...s, status: "pending", note, attempt: only.has(s.id) ? s.attempt - 1 : s.attempt };
    });
    const stale = new Set(t.stages.filter((s) => affected.has(s.id) && !only.has(s.id)).flatMap((s) => s.criteria));
    const checks = Object.fromEntries(Object.entries(t.checks).map(([k, c]) => [k, stale.has(k) ? { ...c, status: "untested" as const, note: "Hasilnya berubah, belum dicek ulang.", stale: true } : c]));
    return { stages, checks };
  }

  private reviewPrompt(t: Task, stage: Stage, byOwner: string | null): string {
    const now = t.artifacts.filter((a) => a.stage === stage.id && a.attempt === stage.attempt);
    const actions = this.store.actions(t.id).filter((a) => a.stage === stage.id);
    const left = t.stages.filter((s) => s.status === "pending");
    const lines = (items: string[]) => items.map((i) => `- ${i}`).join("\n") || "Nggak ada.";
    return `${byOwner ? `Owner minta perubahan:\n\n${byOwner}\n\nTentuin tahap mana yang harus benerin, dan tulis instruksinya di corrections.` : `Tahap "${stage.title}" dari ${this.roles.get(stage.role)?.name ?? stage.role} udah selesai (percobaan ${stage.attempt}).`}

Permintaan awal owner:

${t.request}

${agreedBrief(t)}

## Laporan (klaim, bukan bukti)

${stage.report ?? "Nggak ada."}

## File dan gambar yang dipegang app

${lines(now.map((a) => `${a.name} (${a.kind}, ${a.source})`))}

## Aksi yang beneran tercatat

${lines(actions.map((a) => `${a.claim?.summary ?? a.tool}: ${a.status}`))}

## Eksekusi lokal yang dicatat app

${lines(this.store.runs(t.id, 100).filter((r) => r.stage === stage.id && r.attempt === stage.attempt).map((r) => `${r.title} (${r.op}${r.runtime ? `, ${r.runtime}` : ""}): ${r.status}${r.reason ? `, ${r.reason}` : ""}${r.progress ? `, ${r.progress.done}/${r.progress.total}` : ""}`))}

Simulasi Python, Luau offline, pemeriksaan di Studio Edit, dan Play itu empat bukti yang beda. Jangan anggap satu sebagai pengganti yang lain.

## Yang udah dicek app sendiri

${lines([...Object.values(t.proofs ?? {}).filter((p) => p.stage === stage.id).map((p) => `[${p.criterion}] ${{ verified: "terbukti", failed: "gagal", missing: "buktinya nggak ada" }[p.state]}: ${p.note}`), ...this.store.backups(t.id).filter((b) => !b.auto).map((b) => `Backup ${b.id}: ${b.files.length} file, ${b.verifiedAt ? "checksum cocok" : "belum terverifikasi"}`)])}

## Kriteria yang dinilai sekarang

${lines(criteriaFor(t, stage).map((c) => `[${c.id}] ${c.text} (bukti yang dibutuhin: ${c.evidence})`))}

## Tahap yang belum jalan

${lines(left.map((s) => `${s.id}: ${s.title} (${s.role})`))}

## Tahap yang bisa dikoreksi

${lines(t.stages.filter((s) => s.status !== "pending").map((s) => `${s.id}: ${s.title} (${s.role})`))}

Sisa revisi otomatis: ${Math.max(0, MAX_AUTO_REVISIONS - t.round)}. Cuma kind "fix" yang ngurangin.`;
  }
}
