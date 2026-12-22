import { createHash, randomUUID } from "node:crypto";
import type { Action, ActionClaim, ActionKind, Lane, Task, TimelineEvent } from "../shared.ts";
import { BadAction } from "./errors.ts";
import type { Store } from "./store.ts";

export interface ActRequest {
  /** Id panggilan tool dari provider, buat nyocokin hasilnya. */
  callId: string;
  tool: string;
  kind: ActionKind;
  input: Record<string, unknown>;
  claim: ActionClaim | null;
  flags?: string[];
  /** Dicek waktu izin diminta, dan dicek ulang persis sebelum dijalanin. */
  target?: () => Promise<{ key: string; label: string }>;
  cost?: () => Promise<{ credits: number; label: string }>;
  baseline?: () => Promise<string>;
}

export interface Answer {
  ok: boolean;
  /** Alasan yang dibaca AI. */
  note?: string;
}

interface Waiting {
  settle: (a: Answer) => void;
  request: ActRequest;
}

const ONCE_EVER: ActionKind[] = ["upload", "credit"];

/**
 * Buku izin. Satu izin buat satu aksi, dipakai sekali, dan dicek ulang sebelum jalan. Kalau hasil
 * sebuah aksi nggak pasti, dia ditandai "unknown" dan nggak pernah diulang otomatis.
 */
export class Ledger {
  private waiting = new Map<string, Waiting>();
  /** Id panggilan provider ke id aksi. */
  private calls = new Map<string, string>();

  constructor(
    private store: Store,
    private hooks: { changed: () => void; log: (taskId: string, lane: Lane, kind: TimelineEvent["kind"], text: string) => void },
  ) {}

  /** Proses AI yang minta izin udah mati, jadi izinnya hangus. Yang sempat jalan harus dicek owner. */
  recover(): string[] {
    const unsure = new Set<string>();
    for (const a of this.store.openActions()) {
      if (a.status === "running") this.store.moveAction(a.id, ["running"], { status: "unknown", result: "App ditutup sebelum hasilnya diterima." });
      else if (a.status !== "unknown") this.store.moveAction(a.id, ["pending", "checking"], { status: "cancelled", result: "App ditutup sebelum diputusin.", finishedAt: Date.now() });
      if (a.status === "running" || a.status === "unknown") unsure.add(a.taskId);
    }
    return [...unsure];
  }

  async request(who: { task: Task; stage: string; role: string }, req: ActRequest, signal: AbortSignal): Promise<Answer> {
    const hash = createHash("sha256").update(JSON.stringify([req.kind, req.tool, sorted(req.input)])).digest("hex");
    const before = this.store.actions(who.task.id).filter((a) => a.hash === hash && ["done", "unknown", "running"].includes(a.status));
    if (before.length && ONCE_EVER.includes(req.kind)) {
      return { ok: false, note: "Aksi yang persis sama udah pernah dijalanin di task ini. Pakai hasil yang ada, jangan diulang." };
    }
    const checks = await inspect(req);
    if (signal.aborted) return { ok: false };
    const action: Action = {
      id: randomUUID(), taskId: who.task.id, threadId: who.task.threadId, stage: who.stage, briefVersion: who.task.briefVersion, role: who.role,
      tool: req.tool, kind: req.kind, claim: req.claim, flags: req.flags ?? [], ...checks,
      detail: describe(req.input), hash, duplicate: before.length > 0, status: "pending", result: null,
      createdAt: Date.now(), decidedAt: null, finishedAt: null,
    };
    this.store.addAction(action);
    return new Promise((resolve) => {
      const cancel = () => {
        if (this.store.moveAction(action.id, ["pending", "checking"], { status: "cancelled", result: "Task dihentiin.", finishedAt: Date.now() })) settle({ ok: false });
      };
      const settle = (answer: Answer) => {
        if (!this.waiting.delete(action.id)) return;
        signal.removeEventListener("abort", cancel);
        this.hooks.changed();
        resolve(answer);
      };
      this.waiting.set(action.id, { settle, request: req });
      signal.addEventListener("abort", cancel);
      this.hooks.changed();
    });
  }

  async decide(id: string, hash: string, allow: boolean, rawNote = ""): Promise<string | null> {
    const w = this.waiting.get(id);
    const now = Date.now();
    if (!w) throw new BadAction("Izin ini udah nggak berlaku.");
    if (!allow) {
      const a = this.store.moveAction(id, ["pending"], { status: "denied", decidedAt: now, finishedAt: now });
      if (!a) throw new BadAction("Izin ini lagi diproses.");
      this.hooks.log(a.taskId, "lu", "tool", `Ditolak: ${label(a)}`);
      const note = rawNote.trim();
      w.settle({ ok: false, note });
      return note || null;
    }
    const a = this.store.moveAction(id, ["pending"], { status: "checking" });
    if (!a) throw new BadAction("Izin ini lagi diproses.");
    this.hooks.changed();
    const fresh = await inspect(w.request);
    const drift =
      a.hash !== hash ? "Isinya beda sama yang ditampilin."
      : fresh.blocked ? fresh.blocked
      : fresh.target?.key !== a.target?.key ? `Target berubah dari ${a.target?.label} jadi ${fresh.target?.label}.`
      : fresh.baseline !== a.baseline ? "Isi yang mau diubah udah beda sejak izin diminta."
      : (fresh.cost?.credits ?? 0) > (a.cost?.credits ?? 0) ? `Biaya naik dari ${a.cost?.credits} jadi ${fresh.cost?.credits} kredit.`
      : null;
    if (drift) {
      if (this.store.moveAction(id, ["checking"], { status: "expired", result: drift, finishedAt: Date.now() })) {
        this.hooks.log(a.taskId, "app", "tool", `Izin hangus: ${label(a)}. ${drift}`);
        w.settle({ ok: false, note: `Izinnya hangus sebelum dijalanin. ${drift} Baca ulang kondisi terbaru, lalu ajukan izin baru.` });
      }
      throw new BadAction(`Nggak jadi dijalanin. ${drift}`);
    }
    // Dicatat jalan sebelum provider dikasih tahu. Kalau app mati di antaranya, aksinya jadi "unknown", bukan terulang.
    if (!this.store.moveAction(id, ["checking"], { status: "running", decidedAt: Date.now() })) throw new BadAction("Task-nya keburu dihentiin.");
    this.calls.set(w.request.callId, id);
    this.hooks.log(a.taskId, "lu", "tool", `Diizinin sekali: ${label(a)}`);
    w.settle({ ok: true });
    return null;
  }

  /** Hasil dari provider. Panggilan yang nggak pernah minta izin diabaikan. */
  finish(callId: string, ok: boolean, result: string) {
    const id = this.calls.get(callId);
    if (!id) return;
    this.calls.delete(callId);
    this.store.moveAction(id, ["running"], { status: ok ? "done" : "failed", result: result.slice(0, 4_000), finishedAt: Date.now() });
    this.hooks.changed();
  }

  /** Giliran AI udah selesai. Aksi yang belum ada hasilnya nggak boleh ditebak. */
  close(taskId: string): boolean {
    let unsure = false;
    for (const a of this.store.actions(taskId)) {
      if (a.status === "running") unsure = !!this.store.moveAction(a.id, ["running"], { status: "unknown", result: "Giliran AI berakhir sebelum hasilnya diterima." }) || unsure;
      if (a.status === "unknown") unsure = true;
    }
    return unsure;
  }

  reconcile(id: string, happened: boolean): Action {
    const a = this.store.moveAction(id, ["unknown"], {
      status: happened ? "done" : "failed", result: happened ? "Owner udah ngecek: aksinya jalan." : "Owner udah ngecek: aksinya nggak jalan.", finishedAt: Date.now(),
    });
    if (!a) throw new BadAction("Aksi ini udah dicek.");
    this.hooks.log(a.taskId, "lu", "tool", `${label(a)}: ${happened ? "udah jalan" : "nggak jalan"}`);
    return a;
  }
}

const label = (a: Action) => a.claim?.summary || a.tool;

async function inspect(req: ActRequest): Promise<Pick<Action, "target" | "cost" | "baseline" | "blocked">> {
  const out: Pick<Action, "target" | "cost" | "baseline" | "blocked"> = { target: null, cost: null, baseline: null, blocked: null };
  try {
    [out.target, out.cost, out.baseline] = await Promise.all([req.target?.() ?? null, req.cost?.() ?? null, req.baseline?.() ?? null]);
  } catch (e) {
    out.blocked = e instanceof Error ? e.message : String(e);
  }
  return out;
}

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
  : v;

/** Input tool buat dibaca manusia: kode tampil dengan baris aslinya, bukan "\\n". */
function describe(input: Record<string, unknown>): string {
  return Object.entries(input)
    .map(([k, v]) => {
      const text = typeof v === "string" ? v : JSON.stringify(v, null, 2) ?? "";
      return text.includes("\n") ? `${k}:\n${text}` : `${k}: ${text}`;
    })
    .join("\n");
}
