import { createHash, randomUUID } from "node:crypto";
import type { AccessTerm, Action, ActionClaim, ActionKind, FolderAsk, Lane, RunAsk, Task, TimelineEvent } from "../shared.ts";
import { type Access, inside, short } from "./access.ts";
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

/** Pilihan owner waktu ngizinin satu folder. */
export interface FolderGrant {
  path: string;
  term: AccessTerm;
  everyone: boolean;
}

export interface Choice {
  folder?: FolderGrant;
  run?: RunAsk["terms"][number];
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
  /** File yang nunggu jawaban folder yang sama. */
  private folders = new Map<string, { settle: (a: Answer) => void }[]>();

  constructor(
    private store: Store,
    private hooks: { changed: () => void; log: (taskId: string, lane: Lane, kind: TimelineEvent["kind"], text: string) => void; asked?: (a: Action) => void },
    private access?: Access,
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

  /** Task-nya ditutup atau dibatalin. Izin yang masih kebuka ikut ditutup, tapi catatannya tetap ada. */
  sweep(taskId: string, why: string) {
    for (const a of this.store.actions(taskId)) {
      if (!this.store.moveAction(a.id, ["pending", "checking"], { status: "cancelled", result: why, finishedAt: Date.now() })) continue;
      this.waiting.get(a.id)?.settle({ ok: false });
      if (this.folders.has(a.id)) this.finishFolder(a.id, { ok: false });
    }
  }

  async request(who: { task: Task; stage: string; role: string }, req: ActRequest, signal: AbortSignal): Promise<Answer> {
    const hash = createHash("sha256").update(JSON.stringify([req.kind, req.tool, sorted(req.input)])).digest("hex");
    // Task lanjutan ikut ngecek leluhurnya, supaya upload atau generate yang sama nggak kejadian dua kali.
    const before = [who.task.id, ...ancestors(this.store, who.task)].flatMap((id) => this.store.actions(id)).filter((a) => a.hash === hash && ["done", "unknown", "running"].includes(a.status));
    if (before.length && ONCE_EVER.includes(req.kind)) {
      return { ok: false, note: "Aksi yang persis sama udah pernah dijalanin di task ini atau task sebelumnya. Pakai hasil yang ada, jangan diulang." };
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
    this.hooks.asked?.(action);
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

  /** Minta izin satu folder. Permintaan lain ke folder yang sama nebeng, jadi nggak muncul dialog kedua. */
  folder(who: { task: Task; stage: string; role: string }, file: string, level: FolderAsk["level"], purpose: string, signal: AbortSignal): Promise<Answer> {
    const mine = this.store.actions(who.task.id).filter((a) => a.kind === "folder" && a.role === who.role && a.folder && inside(file, a.folder.path) && covers(a.folder.level, level));
    if (mine.some((a) => a.status === "denied")) return Promise.resolve({ ok: false, note: "Owner udah nolak folder ini buat task ini. Kerjain tanpa itu, dan tulis di laporan apa yang kurang." });
    let action = mine.find((a) => a.status === "pending" && this.folders.has(a.id));
    if (action) this.store.moveAction(action.id, ["pending"], { status: "pending", folder: { ...action.folder!, files: [...new Set([...action.folder!.files, file])].slice(0, 200) } });
    else {
      const options = this.access!.choices(file, who.role);
      if (!options.length) return Promise.resolve({ ok: false, note: "Folder itu nggak bisa diizinin." });
      const path = options[0]!.path;
      action = {
        id: randomUUID(), taskId: who.task.id, threadId: who.task.threadId, stage: who.stage, briefVersion: who.task.briefVersion, role: who.role, tool: "folder", kind: "folder",
        claim: { summary: `${level === "read" ? "Baca" : "Nulis ke"} folder ${short(path)}`, adds: [], changes: [], removes: [], rollback: "Bisa dicabut kapan aja di Pengaturan, Izin folder." },
        flags: [], target: { key: path, label: short(path) }, cost: null, baseline: null, blocked: null, detail: purpose, folder: { path, options, level, files: [file] },
        hash: createHash("sha256").update(JSON.stringify([who.role, path, level])).digest("hex"), duplicate: false, status: "pending", result: null, createdAt: Date.now(), decidedAt: null, finishedAt: null,
      };
      this.store.addAction(action);
      this.folders.set(action.id, []);
      this.hooks.asked?.(action);
    }
    this.hooks.changed();
    const { id } = action;
    return new Promise((resolve) => {
      const cancel = () => {
        this.store.moveAction(id, ["pending"], { status: "cancelled", result: "Task dihentiin.", finishedAt: Date.now() });
        this.finishFolder(id, { ok: false });
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.folders.get(id)!.push({ settle: (a) => (signal.removeEventListener("abort", cancel), resolve(a)) });
    });
  }

  /** Minta izin buat ngejalanin satu versi script. */
  script(who: { task: Task; stage: string; role: string }, ask: RunAsk, signal: AbortSignal): Promise<Answer & { term?: RunAsk["terms"][number] }> {
    const action: Action = {
      id: randomUUID(), taskId: who.task.id, threadId: who.task.threadId, stage: who.stage, briefVersion: who.task.briefVersion, role: who.role, tool: `run:${ask.op}`, kind: "run",
      claim: { summary: `Jalanin ${ask.script}`, adds: [], changes: [ask.writes], removes: [], rollback: "Hasilnya cuma ditulis ke folder itu, dan isi lamanya dibackup dulu." },
      flags: ask.changed ? ["Script ini pernah jalan, tapi versinya udah beda."] : [], target: { key: ask.script, label: ask.script }, cost: null, baseline: null, blocked: null, detail: "", run: ask,
      hash: createHash("sha256").update(JSON.stringify([who.role, ask, Date.now()])).digest("hex"), duplicate: false, status: "pending", result: null, createdAt: Date.now(), decidedAt: null, finishedAt: null,
    };
    this.store.addAction(action);
    this.folders.set(action.id, []);
    this.hooks.asked?.(action);
    this.hooks.changed();
    return new Promise((resolve) => {
      const cancel = () => {
        this.store.moveAction(action.id, ["pending"], { status: "cancelled", result: "Task dihentiin.", finishedAt: Date.now() });
        this.finishFolder(action.id, { ok: false });
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.folders.get(action.id)!.push({ settle: (a) => (signal.removeEventListener("abort", cancel), resolve(a)) });
    });
  }

  private decideRun(a: Action, hash: string, allow: boolean, note: string, term?: Choice["run"]): string | null {
    const now = Date.now();
    if (a.hash !== hash) throw new BadAction("Isinya beda sama yang ditampilin.");
    if (allow && (!term || !a.run!.terms.includes(term))) throw new BadAction("Pilihan izinnya nggak berlaku.");
    if (!this.store.moveAction(a.id, ["pending"], { status: allow ? "done" : "denied", decidedAt: now, finishedAt: now, result: allow ? "Diizinin buat versi script ini." : null })) throw new BadAction("Izin ini udah dijawab.");
    this.hooks.log(a.taskId, "lu", "tool", `${allow ? "Diizinin" : "Ditolak"}: ${label(a)}`);
    this.finishFolder(a.id, allow ? { ok: true, term } as Answer : { ok: false, note: note || "Owner nolak eksekusi ini. Jangan dicoba lagi, laporin sebagai kendala." });
    return allow ? null : note || null;
  }

  private finishFolder(id: string, answer: Answer) {
    const all = this.folders.get(id);
    this.folders.delete(id);
    for (const w of all ?? []) w.settle(answer);
    this.hooks.changed();
  }

  private decideFolder(a: Action, hash: string, allow: boolean, note: string, grant?: FolderGrant): string | null {
    const now = Date.now();
    if (a.hash !== hash) throw new BadAction("Isinya beda sama yang ditampilin.");
    if (allow && (!grant || !a.folder!.options.some((o) => o.path === grant.path))) throw new BadAction("Folder itu nggak ada di pilihan.");
    // Dicek dulu semuanya sebelum statusnya pindah, jadi izin yang gagal disimpan tetap bisa dijawab ulang.
    if (allow) this.access!.add({ path: grant!.path, level: a.folder!.level, term: grant!.term, roles: grant!.everyone ? null : [a.role], taskId: a.taskId });
    if (!this.store.moveAction(a.id, ["pending"], { status: allow ? "done" : "denied", decidedAt: now, finishedAt: now, result: allow ? `Diizinin buat ${short(grant!.path)}.` : null })) throw new BadAction("Izin ini udah dijawab.");
    this.hooks.log(a.taskId, "lu", "tool", allow ? `Folder diizinin: ${short(grant!.path)}` : `Folder ditolak: ${short(a.folder!.path)}`);
    this.finishFolder(a.id, allow ? { ok: true } : { ok: false, note: note || "Owner nolak folder ini. Kerjain tanpa itu, dan tulis di laporan apa yang kurang." });
    return allow ? null : note || null;
  }

  async decide(id: string, hash: string, allow: boolean, rawNote = "", choice?: Choice): Promise<string | null> {
    if (this.folders.has(id)) {
      const a = this.store.actions().find((x) => x.id === id)!;
      return a.run ? this.decideRun(a, hash, allow, rawNote.trim(), choice?.run) : this.decideFolder(a, hash, allow, rawNote.trim(), choice?.folder);
    }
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

function ancestors(store: Store, t: Task): string[] {
  const out: string[] = [];
  for (let id = t.parent?.taskId; id && !out.includes(id); id = store.task(id)?.parent?.taskId) out.push(id);
  return out;
}

const covers = (has: FolderAsk["level"], need: FolderAsk["level"]) => has === need || has === "write";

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
