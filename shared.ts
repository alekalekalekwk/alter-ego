/** "lu" itu owner, "app" itu Duo Studio, sisanya id peran dari konfigurasi. */
export type Lane = string;
export const COORDINATOR = "chatgpt";

export type Provider = "codex" | "claude";
/** Yang bisa dikasih ke peran. Izin eksekusinya diatur app, bukan di sini. */
export const CAPABILITIES = ["files", "studio_read", "studio_edit", "blender", "audio"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface Role {
  id: string;
  name: string;
  title: string;
  /** Kosong kalau belum ada konektornya. */
  via: Provider | null;
  model: string | null;
  can: Capability[];
  about: string;
  instructions: string;
  color: { dark: string; light: string };
}

export interface RoleStatus {
  state: "ready" | "unavailable" | "unknown";
  note: string;
  at: number | null;
}

export type State =
  | "briefing" // ChatGPT nyusun rencana
  | "brief_ready" // nunggu owner
  | "working" // satu tahap lagi dikerjain
  | "reviewing" // ChatGPT ngecek hasil tahap
  | "result_ready" // nunggu owner
  | "held" // diterima sebagian, atau ada peran yang belum nyambung
  | "reconcile" // ada aksi yang hasilnya nggak pasti
  | "done"
  | "cancelled"
  | "stopped"
  | "failed";

/** Bukti yang cocok buat satu kriteria. App nolak "lulus" kalau buktinya nggak ada. */
export type EvidenceKind = "file" | "visual" | "motion" | "audio" | "runtime" | "human";

export interface Criterion {
  id: string;
  text: string;
  evidence: EvidenceKind;
  required: boolean;
}

export interface StagePlan {
  id: string;
  role: string;
  title: string;
  kind: "design" | "integration" | "check";
  instructions: string;
  deliverables: string[];
  criteria: string[];
  /** Id tahap yang harus lolos duluan. */
  needs: string[];
  tools: Capability[];
}

export interface Stage extends StagePlan {
  status: "pending" | "running" | "review" | "done" | "held" | "blocked";
  attempt: number;
  report: string | null;
  /** Brief perbaikan yang belum dikerjain. */
  note: string | null;
  session: string | null;
}

export interface Brief {
  title: string;
  goal: string;
  scope: string[];
  limits: string[];
  risks: string[];
  visual_direction: string;
  technical_notes: string;
  /** Ringkasan obrolan yang relevan, buat worker. */
  context_summary: string;
  references: string[];
  criteria: Criterion[];
  stages: StagePlan[];
}

export type CheckStatus = "pass" | "fail" | "untested" | "na";

export interface Check {
  criterion: string;
  status: CheckStatus;
  note: string;
  /** Siapa yang nyatain. */
  by: Lane;
  at: number;
  /** Hasilnya udah berubah sejak dicek. */
  stale?: boolean;
}

export interface Correction {
  stage: string;
  /** "evidence" cuma minta bukti, jadi nggak ngabisin jatah revisi. */
  kind: "fix" | "evidence";
  instruction: string;
}

export interface Review {
  stage: string;
  attempt: number;
  verdict: "pass" | "revise" | "owner";
  headline: string;
  summary: string;
  checks: Check[];
  corrections: Correction[];
  recommendation: { label: string; effect: string };
  /** Pembuat dan pemeriksa pakai provider yang sama. */
  selfReview: boolean;
  at: number;
}

export interface Clip {
  /** Path relatif di folder project. */
  file: string;
  /** Kosong kalau fps sumbernya nggak tetap atau nggak diketahui. */
  fps: number | null;
  markers: { name: string; time: number }[];
  cases: { name: string; time: number; status: CheckStatus; note: string }[];
}

export interface Artifact {
  id: string;
  name: string;
  kind: "image" | "audio" | "video" | "model" | "file";
  /** Nama salinan yang nggak berubah di data/media. */
  media: string;
  hash: string;
  size: number;
  stage: string;
  attempt: number;
  source: string;
  at: number;
  clip?: Clip;
}

export interface Usage {
  input: number;
  output: number;
  /** Perkiraan dari provider, dalam dolar. */
  cost: number | null;
}

export interface Task {
  id: string;
  threadId: string;
  title: string;
  request: string;
  images: string[];
  state: State;
  resumeState: State | null;
  briefVersion: number;
  brief: Brief | null;
  briefs: { version: number; brief: Brief; at: number; approvedAt: number | null }[];
  stages: Stage[];
  artifacts: Artifact[];
  checks: Record<string, Check>;
  reviews: Review[];
  round: number;
  evidenceRound: number;
  /** Permintaan owner yang belum diproses ChatGPT. */
  note: string | null;
  ownerNotes: string[];
  decision: { kind: "full" | "partial"; text: string; at: number } | null;
  coordinatorSession: string | null;
  usage: Record<string, Usage>;
  pauseNext: boolean;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineEvent {
  id: number;
  /** Id obrolan atau id task. */
  taskId: string;
  lane: Lane;
  kind: "message" | "tool" | "image" | "audio" | "brief" | "review" | "proposal" | "art_direction" | "error" | "internal" | "task" | "decision";
  text: string;
  at: number;
}

export interface Thread {
  id: string;
  title: string;
  topic: string | null;
  pinned: boolean;
  archived: boolean;
  /** Dihapus owner, tapi masih bisa dipulihin. */
  deletedAt?: number | null;
  /** Judulnya masih boleh diganti ChatGPT. */
  autoTitle: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Decision {
  id: string;
  /** Berlaku buat semua topik. Kalau nggak, cuma buat topik atau obrolan asalnya. */
  project: boolean;
  topic: string | null;
  threadId: string | null;
  taskId: string | null;
  text: string;
  source: string;
  status: "proposed" | "locked" | "released";
  at: number;
  decidedAt: number | null;
}

export type ActionKind = "studio" | "upload" | "credit" | "blender" | "play" | "save" | "cloud" | "file" | "other";

export interface ActionClaim {
  summary: string;
  adds: string[];
  changes: string[];
  removes: string[];
  rollback: string;
}

/** Satu izin buat satu aksi. Disimpan ke disk, jadi restart nggak bisa ngulang atau ngilangin jejaknya. */
export interface Action {
  id: string;
  taskId: string;
  threadId: string;
  stage: string;
  briefVersion: number;
  role: string;
  tool: string;
  kind: ActionKind;
  /** Penjelasan dari AI. Ini klaim, bukan hasil pemeriksaan app. */
  claim: ActionClaim | null;
  /** Yang ditemuin app sendiri di input. */
  flags: string[];
  target: { key: string; label: string } | null;
  cost: { credits: number; label: string } | null;
  baseline: string | null;
  detail: string;
  hash: string;
  duplicate: boolean;
  /** Info penting yang kurang. Selama ada isinya, aksi nggak bisa diizinin. */
  blocked: string | null;
  status: "pending" | "checking" | "running" | "done" | "failed" | "denied" | "cancelled" | "expired" | "unknown";
  result: string | null;
  createdAt: number;
  decidedAt: number | null;
  finishedAt: number | null;
}

/** Id obrolan dari versi sebelum ada banyak obrolan. */
export const LEGACY_CHAT = "obrolan";

export interface OldChat {
  id: string;
  title: string;
  folder: string;
  at: number;
}

export interface ChatLine {
  lane: Lane;
  text: string;
}

export interface VisualProposal {
  text: string;
  from: string;
  reason: string;
  at: number;
}

export interface Snapshot {
  project: string;
  simulation: boolean;
  roles: (Role & { status: RoleStatus })[];
  roleError: string | null;
  threads: Thread[];
  trash: Thread[];
  tasks: Task[];
  /** Izin yang nunggu, plus aksi yang hasilnya nggak pasti. */
  actions: Action[];
  decisions: Decision[];
  visual: { text: string; proposal: VisualProposal | null };
  activeTaskId: string | null;
  queue: string[];
  chat: { threadId: string; lane: Lane } | null;
  /** Folder dan situs yang boleh jadi sumber gambar. */
  folders: string[];
  hosts: string[];
}

/** Kondisi satu gambar yang disebut di pesan. */
export type Picture =
  | { state: "ready"; media: string; name: string; path: string | null }
  | { state: "locked"; folders: { path: string; label: string }[] }
  | { state: "remote"; host: string }
  | { state: "cloud" | "missing" | "denied"; path: string }
  | { state: "blocked"; why: string };

export const RUNNING: State[] = ["briefing", "working", "reviewing"];
export const WAITING: State[] = ["brief_ready", "result_ready", "reconcile", "failed"];
export const MAX_AUTO_REVISIONS = 2;

export const STATE_LABEL: Record<State, string> = {
  briefing: "Nyusun brief", brief_ready: "Menunggu persetujuan brief", working: "Dikerjakan", reviewing: "Direview",
  result_ready: "Menunggu keputusan", held: "Ditahan", reconcile: "Perlu dicek", done: "Selesai", cancelled: "Dibatalkan",
  stopped: "Berhenti", failed: "Gagal",
};

/** Tahap yang kepotong balik nunggu dengan nomor percobaan yang sama, supaya buktinya tetap nyambung. */
export const interrupted = (stages: Stage[]): Stage[] =>
  stages.map((s) => (s.status === "running" ? { ...s, status: "pending", attempt: s.attempt - 1 } : s));

/** Kriteria yang belum lulus, dihitung app dari status per kriteria. */
export function tally(task: Pick<Task, "brief" | "checks">) {
  const out = { pass: 0, fail: 0, untested: 0, total: 0 };
  for (const c of task.brief?.criteria ?? []) {
    const s = task.checks[c.id]?.status ?? "untested";
    if (s === "na") continue;
    out.total++;
    out[s]++;
  }
  return out;
}

/** Versi hasil dengan kriteria lulus terbanyak, buat ditampilin kalau jatah revisi habis. */
export function bestReview(task: Pick<Task, "reviews">): Review | null {
  const score = (r: Review) => r.checks.reduce((n, c) => n + (c.status === "pass" ? 1 : c.status === "fail" ? -1 : 0), 0);
  const last = task.reviews.at(-1);
  return task.reviews.filter((r) => r.stage === last?.stage).reduce<Review | null>((a, r) => (!a || score(r) >= score(a) ? r : a), null);
}
