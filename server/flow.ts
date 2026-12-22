import { randomUUID } from "node:crypto";
import { type Approval, type Asker, MAX_AUTO_REVISIONS, RUNNING, type Snapshot, type State, type Task, type TimelineEvent } from "../shared.ts";
import type { Answer, Ask, Builder, Director, RunContext } from "./agents.ts";
import { BadAction } from "./errors.ts";
import type { Store } from "./store.ts";

const needsClaude = (t: Task) => t.brief?.needs_claude !== false || !wantsAssets(t);
const wantsAssets = (t: Task) => (t.useBlender || t.useAudio) && (t.brief?.assets?.length ?? 0) > 0;

/** Input tool buat dibaca manusia: kode tampil dengan baris aslinya, bukan "\\n". */
function describeInput(input: Record<string, unknown>): string {
  return Object.entries(input)
    .map(([k, v]) => {
      const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
      return text.includes("\n") ? `${k}:\n${text}` : `${k}: ${text}`;
    })
    .join("\n");
}

interface PendingApproval extends Approval {
  settle: (answer: Answer) => void;
}

/**
 * Alur kerja. Cuma satu giliran AI yang jalan di satu waktu, lintas semua task,
 * jadi ChatGPT dan Claude nggak pernah megang Studio barengan.
 */
export class Flow {
  private queue: string[] = [];
  private active: { taskId: string; abort: AbortController } | null = null;
  private approvals = new Map<string, PendingApproval>();
  /** Tool yang udah diizinin sampai task selesai. Sengaja nggak disimpan ke disk. */
  private allowed = new Map<string, Set<string>>();

  constructor(
    private store: Store,
    private agents: { director: Director; builder: Builder },
    private hooks: { changed: () => void; event: (e: TimelineEvent) => void; saved?: (t: Task) => void },
  ) {}

  snapshot(): Omit<Snapshot, "chat"> {
    return {
      tasks: this.store.tasks(),
      approvals: [...this.approvals.values()].map(({ settle: _, ...a }) => a),
      activeTaskId: this.active?.taskId ?? null,
    };
  }

  create(request: string, tools: Pick<Task, "useStudio" | "useBlender" | "useAudio">, images: string[] = []): Task {
    const text = request.trim();
    if (!text) throw new BadAction("Permintaannya masih kosong.");
    const now = Date.now();
    const task = this.store.save({
      id: randomUUID().slice(0, 8), title: text.split("\n")[0]!.slice(0, 60), request: text, images, ...tools,
      state: "briefing", resumeState: null, brief: null, review: null, report: null, craft: null, note: null, assetNote: null, ownerNotes: [], round: 0,
      directorThread: null, artistThread: null, builderSession: null, error: null, createdAt: now, updatedAt: now,
    });
    this.log(task.id, "lu", "message", text);
    for (const name of images) this.log(task.id, "lu", "image", name);
    this.enqueue(task.id);
    return task;
  }

  approve(id: string) {
    const t = this.need(id, ["brief_ready", "result_ready"]);
    if (t.state === "brief_ready") {
      this.log(id, "lu", "message", "Brief disetujui.");
      this.move(t, { state: wantsAssets(t) ? "crafting" : "building", note: null, assetNote: null, round: 0 });
      this.enqueue(id);
    } else {
      this.log(id, "lu", "message", "Hasil diterima.");
      this.allowed.delete(id);
      this.move(t, { state: "done" });
    }
  }

  /** `who` cuma ngaruh di tahap hasil: siapa yang benerin. */
  revise(id: string, rawNote: string, who: Asker = "claude") {
    const t = this.need(id, ["brief_ready", "result_ready"]);
    const note = rawNote.trim();
    if (!note) throw new BadAction("Tulis dulu apa yang mau diubah.");
    this.log(id, "lu", "message", note);
    if (t.state === "brief_ready") {
      this.move(t, { state: "briefing", note });
    } else {
      if (who === "chatgpt" && !t.useBlender && !t.useAudio) throw new BadAction("Task ini nggak nyambung ke Blender atau ElevenLabs.");
      const ownerNotes = [...(t.ownerNotes ?? []), note];
      this.move(
        t,
        who === "chatgpt"
          ? { state: "crafting", assetNote: note, note: null, ownerNotes, round: 0 }
          : { state: "building", note, assetNote: null, ownerNotes, round: 0 },
      );
    }
    this.enqueue(id);
  }

  stop(id: string) {
    const t = this.need(id, RUNNING);
    this.queue = this.queue.filter((q) => q !== id);
    this.move(t, { state: "stopped", resumeState: t.state });
    if (this.active?.taskId === id) this.active.abort.abort();
    this.log(id, "app", "message", "Task dihentiin.");
  }

  resume(id: string) {
    const t = this.need(id, ["stopped", "failed"]);
    this.move(t, { state: t.resumeState ?? "briefing", resumeState: null, error: null });
    this.enqueue(id);
  }

  ask: Ask = (task, lane, { tool, input, note, onceOnly = false }, signal) => {
    if (!onceOnly && this.allowed.get(task.id)?.has(`${lane}:${tool}`)) return Promise.resolve({ ok: true });
    if (signal.aborted) return Promise.resolve({ ok: false });
    return new Promise((resolve) => {
      const id = randomUUID();
      const settle = (answer: Answer) => {
        if (!this.approvals.delete(id)) return;
        signal.removeEventListener("abort", cancel);
        this.hooks.changed();
        resolve(answer);
      };
      const cancel = () => settle({ ok: false });
      signal.addEventListener("abort", cancel);
      const detail = [note, describeInput(input)].filter(Boolean).join("\n\n");
      this.approvals.set(id, { id, taskId: task.id, lane, tool, detail, onceOnly, settle });
      this.hooks.changed();
    });
  };

  answer(approvalId: string, decision: "once" | "task" | "deny", rawNote = "") {
    const a = this.approvals.get(approvalId);
    if (!a) throw new BadAction("Permintaan izin ini udah nggak berlaku.");
    if (decision === "task") {
      if (a.onceOnly) throw new BadAction("Yang ini harus diizinin satu-satu.");
      const set = this.allowed.get(a.taskId) ?? new Set();
      this.allowed.set(a.taskId, set.add(`${a.lane}:${a.tool}`));
    }
    const label = { once: "Diizinin sekali", task: "Diizinin selama task ini", deny: "Ditolak" }[decision];
    this.log(a.taskId, "lu", "tool", `${label}: ${a.tool.replace(/^mcp__.+?__/, "")}`);
    const note = decision === "deny" ? rawNote.trim() : "";
    if (note) {
      this.log(a.taskId, "lu", "message", note);
      // Ikut dicatat sebagai perubahan dari user, supaya review berikutnya tahu.
      const t = this.store.task(a.taskId)!;
      this.move(t, { ownerNotes: [...(t.ownerNotes ?? []), note] });
    }
    a.settle(decision === "deny" ? { ok: false, note } : { ok: true });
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

  private log(taskId: string, lane: TimelineEvent["lane"], kind: TimelineEvent["kind"], text: string) {
    this.hooks.event(this.store.addEvent({ taskId, lane, kind, text }));
  }

  private enqueue(id: string) {
    if (!this.queue.includes(id)) this.queue.push(id);
    void this.drain();
  }

  private async drain() {
    if (this.active) return;
    const taskId = this.queue.shift();
    if (!taskId) return;
    const abort = new AbortController();
    this.active = { taskId, abort };
    this.hooks.changed();
    try {
      while (!abort.signal.aborted && (await this.step(taskId, abort.signal)));
    } catch (e) {
      const t = this.store.task(taskId)!;
      // Kalau dihentiin user, stop() udah nyimpen state-nya.
      if (!abort.signal.aborted && RUNNING.includes(t.state)) {
        const error = e instanceof Error ? e.message : String(e);
        this.log(taskId, "app", "error", error);
        this.move(t, { state: "failed", resumeState: t.state, error });
      }
    } finally {
      this.active = null;
      this.hooks.changed();
      void this.drain();
    }
  }

  /** Jalanin satu tahap. Balikin true kalau tahap berikutnya bisa langsung jalan. */
  private async step(id: string, signal: AbortSignal): Promise<boolean> {
    const t = this.store.task(id)!;
    const ctx = (lane: "chatgpt" | "claude", key: "directorThread" | "artistThread" | "builderSession"): RunContext => ({
      signal,
      log: (kind, text) => !signal.aborted && this.log(id, lane, kind, text),
      remember: (value) => void this.store.save({ ...this.store.task(id)!, [key]: value }),
    });
    const { director, builder } = this.agents;

    if (t.state === "briefing") {
      const brief = await director.brief(t, ctx("chatgpt", "directorThread"));
      signal.throwIfAborted();
      this.log(id, "chatgpt", "brief", JSON.stringify(brief));
      this.move(this.store.task(id)!, { state: "brief_ready", brief, title: brief.title, note: null });
      return false;
    }

    if (t.state === "crafting") {
      const craft = await director.craft(t, ctx("chatgpt", "artistThread"));
      signal.throwIfAborted();
      this.log(id, "chatgpt", "message", craft.report);
      // Kalau cuma aset yang direvisi, Claude tetap lewat buat masukin versi barunya.
      const next = t.note || needsClaude(t) ? "building" : "reviewing";
      this.move(this.store.task(id)!, { state: next, craft, assetNote: null });
      return true;
    }

    if (t.state === "building") {
      const report = await builder.build(t, ctx("claude", "builderSession"));
      signal.throwIfAborted();
      this.move(this.store.task(id)!, { state: "reviewing", report, note: null });
      return true;
    }

    if (t.state === "reviewing") {
      const review = await director.review(t, ctx("chatgpt", "directorThread"));
      signal.throwIfAborted();
      this.log(id, "chatgpt", "review", JSON.stringify(review));
      const again = review.verdict === "revise" && t.round < MAX_AUTO_REVISIONS;
      const canCraft = t.useBlender || t.useAudio;
      const list = (items: string[]) => (items.length ? [review.summary, ...items.map((i) => `- ${i}`)].join("\n") : null);
      const assetNote = canCraft ? list(review.asset_issues) : null;
      const note = list(canCraft ? review.issues : [...review.issues, ...review.asset_issues]) ?? (assetNote ? null : review.summary);
      this.move(
        this.store.task(id)!,
        again ? { state: assetNote ? "crafting" : "building", review, note, assetNote, round: t.round + 1 } : { state: "result_ready", review },
      );
      return again;
    }

    return false;
  }
}
