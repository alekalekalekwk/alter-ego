import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type Artifact, type CheckStatus, COORDINATOR, type Decision, interrupted, type Lane, MAX_AUTO_REVISIONS, type Review, type Role, RUNNING,
  type Stage, type State, type Task, type TimelineEvent, type Usage,
} from "../shared.ts";
import type { Agents, Outcome, RunContext } from "./agents.ts";
import { WORKSPACE } from "./config.ts";
import { BadAction } from "./errors.ts";
import { criteriaFor, downstream, settle } from "./evidence.ts";
import type { Ledger } from "./ledger.ts";
import type { Recall, RecallInput } from "./recall.ts";
import { keep, keepMedia } from "./media.ts";
import { agreedBrief, decisionList, handoff, handoffPath, locked, saveHandoff } from "./memory.ts";
import { checkPlan, TOOL_NAMES } from "./plan.ts";
import { insideWorkspace } from "./policy.ts";
import type { Roles } from "./roles.ts";
import type { Store } from "./store.ts";

/** Permintaan bukti nggak ngabisin jatah revisi, tapi tetap dibatesin supaya nggak muter terus. */
const MAX_EVIDENCE = 2;

/**
 * Yang ngejalanin rencana ChatGPT. Cuma satu tahap yang jalan di satu waktu, lintas semua obrolan,
 * dan setiap tahap balik ke ChatGPT buat direview.
 */
export class Flow {
  private queue: string[] = [];
  private active: { taskId: string; abort: AbortController } | null = null;

  constructor(
    private store: Store,
    private agents: Agents,
    private roles: Roles,
    private ledger: Ledger,
    private hooks: { changed: () => void; event: (e: TimelineEvent) => void; saved?: (t: Task) => void; accepted?: (t: Task) => void },
    private memory?: Recall,
  ) {}

  state() {
    return { activeTaskId: this.active?.taskId ?? null, queue: [...this.queue] };
  }

  recover(unsure: string[]) {
    for (const id of unsure) {
      const t = this.store.task(id);
      if (t && t.state !== "reconcile") this.move(t, { state: "reconcile", resumeState: t.resumeState ?? "working" });
    }
  }

  create(threadId: string, request: string, images: string[] = []): Task {
    const text = request.trim();
    if (!text) throw new BadAction("Permintaannya masih kosong.");
    if (!this.store.thread(threadId)) throw new BadAction("Obrolannya nggak ketemu.");
    const now = Date.now();
    const task = this.store.save({
      id: randomUUID().slice(0, 8), threadId, title: text.split("\n")[0]!.slice(0, 60), request: text, images, state: "briefing", resumeState: null,
      briefVersion: 0, brief: null, briefs: [], stages: [], artifacts: [], checks: {}, reviews: [], round: 0, evidenceRound: 0, note: null, ownerNotes: [],
      decision: null, coordinatorSession: null, usage: {}, pauseNext: false, error: null, createdAt: now, updatedAt: now,
    });
    this.log(threadId, "app", "task", task.id);
    this.enqueue(task.id);
    return task;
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
  revise(id: string, rawNote: string, who = "auto") {
    const t = this.need(id, ["brief_ready", "result_ready", "held"]);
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
      this.say(t, "lu", note);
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
    this.move(t, { state: "stopped", resumeState: t.state, stages: interrupted(t.stages), pauseNext: false, error: null });
    if (this.active?.taskId === id) this.active.abort.abort();
    this.log(id, "app", "message", "Task dihentiin.");
  }

  /** Berhenti setelah tahap sekarang selesai, bukan di tengah jalan. */
  pause(id: string, on: boolean) {
    this.move(this.need(id, RUNNING), { pauseNext: on });
  }

  cancel(id: string) {
    const t = this.need(id, ["brief_ready", "result_ready", "held", "stopped", "failed"]);
    this.say(t, "lu", `Task "${t.title}" dibatalin.`);
    this.move(t, { state: "cancelled", resumeState: null });
  }

  resume(id: string) {
    const t = this.need(id, ["stopped", "failed", "held"]);
    if (t.state === "held" && !t.stages.some((s) => s.status === "blocked")) throw new BadAction("Task ini ditahan sama lu. Minta revisi buat ngebuka brief baru.");
    const stages = t.stages.map((s) => (s.status === "blocked" ? { ...s, status: "pending" as const } : s));
    this.move(t, { state: t.resumeState ?? (t.brief ? "working" : "briefing"), resumeState: null, stages, error: null });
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

  async decide(actionId: string, hash: string, allow: boolean, note?: string) {
    const said = await this.ledger.decide(actionId, hash, allow, note);
    if (!said) return;
    const t = this.store.task(this.store.actions().find((a) => a.id === actionId)!.taskId)!;
    this.log(t.id, "lu", "message", said);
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
    if (!states.includes(t.state)) throw new BadAction("Task ini udah pindah tahap. Cek lagi kondisi terbarunya.");
    return t;
  }

  private move(task: Task, patch: Partial<Task>): Task {
    const next = this.store.save({ ...task, ...patch });
    this.hooks.saved?.(next);
    this.hooks.changed();
    return next;
  }

  private log(id: string, lane: Lane, kind: TimelineEvent["kind"], text: string) {
    this.hooks.event(this.store.addEvent({ taskId: id, lane, kind, text }));
  }

  /** Masuk obrolan dan riwayat task. */
  private say(t: Task, lane: Lane, text: string) {
    this.log(t.threadId, lane, "message", text);
    this.log(t.id, lane, "message", text);
    const thread = this.store.thread(t.threadId);
    if (thread) this.store.saveThread({ ...thread, updatedAt: Date.now() });
  }

  private enqueue(id: string) {
    if (!this.queue.includes(id)) this.queue.push(id);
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
      while (!abort.signal.aborted && (await this.step(id, abort.signal))) {
        const t = this.store.task(id)!;
        if (this.ledger.close(id)) break;
        if (t.pauseNext && RUNNING.includes(t.state)) {
          this.move(t, { state: "stopped", resumeState: t.state, pauseNext: false, error: null });
          this.log(id, "app", "message", "Dijeda setelah tahap selesai.");
          break;
        }
      }
    } catch (e) {
      const t = this.store.task(id)!;
      // Kalau dihentiin owner, stop() udah nyimpen state-nya.
      if (!abort.signal.aborted && RUNNING.includes(t.state)) {
        const error = e instanceof Error ? e.message : String(e);
        this.log(id, "app", "error", error);
        this.move(t, { state: "failed", resumeState: t.state, stages: interrupted(t.stages), error });
      }
    } finally {
      if (this.ledger.close(id)) {
        const t = this.store.task(id)!;
        this.move(t, { state: "reconcile", resumeState: RUNNING.includes(t.state) ? t.state : (t.resumeState ?? t.state), pauseNext: false });
      }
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
    const usageKey = `${role}:${stage && role !== COORDINATOR ? stage.id : "koordinasi"}`;
    return {
      signal,
      remember,
      log: (kind, text) => {
        if (signal.aborted) return;
        this.log(t.id, role, kind, text);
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
      act: (req) => (stage && role !== COORDINATOR ? this.ledger.request({ task: this.store.task(t.id)!, stage: stage.id, role }, req, signal) : Promise.resolve({ ok: false })),
      done: (callId, ok, result) => this.ledger.finish(callId, ok, result),
    };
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

  private async plan(t: Task, signal: AbortSignal): Promise<boolean> {
    const roles = this.roles.all();
    const ctx = this.context(t, null, COORDINATOR, signal, (coordinatorSession) => void this.store.save({ ...this.store.task(t.id)!, coordinatorSession }));
    const accepted = t.stages.filter((s) => s.status === "done").map((s) => `- ${s.title}: ${s.report?.slice(0, 1_500) ?? ""}`).join("\n");
    const request = t.note
      ? `Owner minta brief-nya diubah:\n\n${t.note}\n\nTulis ulang brief dan tahapnya secara lengkap.${accepted ? `\n\nTahap yang udah selesai, jangan dikerjain ulang kecuali diminta:\n${accepted}` : ""}`
      : t.request;
    const hint = [this.store.thread(t.threadId)?.topic, t.request].filter(Boolean).join(" ");
    const memory = await this.recall({ role: COORDINATOR, query: `${request} ${t.brief?.title ?? ""}`.slice(0, 2_000), hint, session: t.coordinatorSession }, t);
    signal.throwIfAborted();
    const context = `Peran yang tersedia:\n${this.roster(roles)}\n\nKeputusan yang dikunci owner:\n${decisionList(locked(this.store, t.threadId))}${memory && `\n\n${memory}\n\nMasukin fakta yang dibutuhin worker ke context_summary dan references, lengkap dengan nama sumbernya.`}`;
    const chatSession = this.store.get<{ session: string | null }>(`chat:${t.threadId}:${COORDINATOR}`)?.session ?? null;

    let problems: string[] = [];
    for (let i = 0; i < 2; i++) {
      const raw = await this.agents.coordinator.plan(this.store.task(t.id)!, { request, context, images: i ? [] : t.images, chatSession, problems }, ctx);
      signal.throwIfAborted();
      const checked = checkPlan(raw, roles);
      problems = checked.problems;
      if (problems.length) {
        this.log(t.id, "app", "tool", `Rencana ditolak app: ${problems.join(" ")}`);
        continue;
      }
      const { brief } = checked;
      const now = this.store.task(t.id)!;
      const version = now.briefVersion + 1;
      this.log(t.id, COORDINATOR, "message", `Brief v${version}: ${brief.goal}`);
      this.move(now, {
        state: "brief_ready", title: brief.title, brief, briefVersion: version, briefs: [...now.briefs, { version, brief, at: Date.now(), approvedAt: null }],
        stages: brief.stages.map((s) => ({ ...s, status: "pending", attempt: 0, report: null, note: null, session: null })),
        checks: {}, artifacts: now.artifacts.map((a) => ({ ...a, stage: `v${now.briefVersion}/${a.stage}` })), reviews: now.reviews.map((r) => ({ ...r, stage: `v${now.briefVersion}/${r.stage}` })),
        round: 0, evidenceRound: 0, note: null,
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

  private async work(t: Task, signal: AbortSignal): Promise<boolean> {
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
      this.log(t.id, "app", "error", `${plan.title} ditahan. ${why} Paket serah terimanya ada di ${handoffPath(t, stage)}.`);
      this.patchStage(t.id, plan.id, { status: "blocked" }, { state: "held", resumeState: "working", error: `${why} Paket serah terimanya udah disiapin di ${handoffPath(t, stage)}.` });
      return false;
    }
    this.patchStage(t.id, plan.id, { status: "running", attempt: stage.attempt });
    const query = [t.title, t.request, t.brief!.goal, stage.title, stage.note].filter(Boolean).join("\n").slice(0, 2_000);
    const memory = await this.recall({ role: role.id, query, hint: this.store.thread(t.threadId)?.topic ?? "", session: stage.session }, t);
    signal.throwIfAborted();
    const prompt = handoff(this.store, this.store.task(t.id)!, stage, role, memory);
    saveHandoff(t, stage, prompt);
    this.log(t.id, "app", "message", `Diserahin ke ${role.name}: ${stage.title}`);

    const ctx = this.context(t, stage, role.id, signal, (session) => {
      this.patchStage(t.id, stage.id, { session });
      this.memory?.bind(t.threadId, role.id, session);
    });
    const out = await this.agents.workers[role.via!].work({ task: this.store.task(t.id)!, stage, role, prompt, images: stage.session ? [] : t.images }, ctx);
    signal.throwIfAborted();
    this.attach(t.id, this.collect(out, stage, role));
    this.log(t.id, role.id, "message", out.report);
    this.patchStage(t.id, stage.id, { status: "review", report: out.report, note: null }, { state: "reviewing" });
    return true;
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
    const raw = await this.agents.coordinator.review(t, stage, `${this.reviewPrompt(t, stage, byOwner)}${memory && `\n\n${memory}`}`, ctx);
    signal.throwIfAborted();
    const now = this.store.task(t.id)!;
    const review: Review = settle(
      now, stage,
      { ...raw, stage: stage.id, attempt: stage.attempt, at: Date.now(), selfReview: maker?.via === this.roles.coordinator().via },
      this.store.actions(t.id),
    );
    const checks = { ...now.checks, ...Object.fromEntries(review.checks.map((c) => [c.criterion, c])) };
    this.log(t.id, COORDINATOR, "message", `${review.headline}\n\n${review.summary}`);
    const base = { reviews: [...now.reviews, review], checks, note: null };

    const fixes = review.corrections.filter((c) => c.kind === "fix");
    const asks = review.corrections.filter((c) => c.kind === "evidence");
    const canFix = !fixes.length || byOwner !== null || now.round < MAX_AUTO_REVISIONS;
    const canAsk = !asks.length || now.evidenceRound < MAX_EVIDENCE;
    if (review.corrections.length && canFix && (fixes.length || canAsk)) {
      const todo = canAsk ? review.corrections : fixes;
      for (const c of todo) this.log(t.id, COORDINATOR, "message", `Brief perbaikan buat ${this.roles.get(t.stages.find((s) => s.id === c.stage)!.role)?.name}: ${c.instruction}`);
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

## Kriteria yang dinilai sekarang

${lines(criteriaFor(t, stage).map((c) => `[${c.id}] ${c.text} (bukti yang dibutuhin: ${c.evidence})`))}

## Tahap yang belum jalan

${lines(left.map((s) => `${s.id}: ${s.title} (${s.role})`))}

## Tahap yang bisa dikoreksi

${lines(t.stages.filter((s) => s.status !== "pending").map((s) => `${s.id}: ${s.title} (${s.role})`))}

Sisa revisi otomatis: ${Math.max(0, MAX_AUTO_REVISIONS - t.round)}.`;
  }
}
