/** "lu" itu owner, "app" itu Duo Studio, sisanya id peran dari konfigurasi. */
export type Lane = string;
export const COORDINATOR = "chatgpt";

export type Provider = "codex" | "claude";
/** Yang bisa dikasih ke peran. Izin eksekusinya diatur app, bukan di sini. */
export const CAPABILITIES = ["files", "run", "studio_read", "studio_edit", "blender", "audio"] as const;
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
  /** Pemeriksaan yang dijalanin app sendiri. Kosong kalau cuma bisa dinilai. */
  verify?: VerifySpec | null;
}

export interface VerifySpec {
  type: "csv" | "backup" | "run";
  /** csv: file yang diperiksa, relatif dari workspace. */
  file: string | null;
  rows: number | null;
  /** Kolom yang bareng-bareng nggak boleh dobel. */
  key: string[];
  numeric: string[];
  limits: { column: string; min: number | null; max: number | null }[];
  /** Kolom fase yang nggak boleh kebulatan, minimal sekian angka desimal. */
  phase: { column: string; decimals: number } | null;
  /** run: jenis tes yang harus lolos. Python nggak bisa gantiin Luau. */
  op: CodeOp | null;
}

/** Hasil pemeriksaan app sendiri, bukan klaim worker. */
export interface Proof {
  criterion: string;
  state: "verified" | "failed" | "missing";
  note: string;
  stage: string;
  attempt: number;
  at: number;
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
  /** Runtime tes yang wajib ada sebelum tahap mulai. */
  runs?: CodeOp[];
  /** Paket Python yang dibutuhin tesnya. */
  packages?: string[];
}

export type CodeOp = "python" | "luau" | "node";
export type OpId = "inspect" | "checksum" | "backup" | CodeOp | "media" | "report";
export type OpPolicy = "off" | "ask" | "task" | "project";
export const OP_POLICY: Record<OpPolicy, string> = { off: "Disabled", ask: "Ask every time", task: "Allow for this task", project: "Allow approved operation for this project" };

export interface OpInfo {
  id: OpId;
  label: string;
  about: string;
  /** True kalau ngejalanin script proyek. Sisanya kode app sendiri. */
  code: boolean;
  roles: string[];
  policy: OpPolicy;
  runtime: { path: string; version: string; hash: string } | null;
  ready: boolean;
  /** Kenapa belum bisa dipakai. */
  note: string;
}

/** Izin buat satu script dalam satu versi. Berubah satu byte aja, izinnya nggak berlaku. */
export interface RunGrant {
  id: string;
  key: string;
  op: CodeOp;
  role: string;
  script: string;
  args: string[];
  bundle: string;
  taskId: string | null;
  at: number;
  usedAt: number | null;
}

export interface RunAsk {
  op: CodeOp;
  script: string;
  args: string[];
  runtime: string;
  reads: string[];
  writes: string;
  timeout: number;
  /** Script ini pernah diizinin, tapi isinya udah beda. */
  changed: boolean;
  terms: ("once" | "task" | "project")[];
}

export interface RunRecord {
  id: string;
  op: OpId;
  role: string;
  taskId: string;
  threadId: string;
  stage: string;
  attempt: number;
  title: string;
  script: string | null;
  args: string[];
  /** technical: alatnya yang bermasalah, bukan hasil kerjanya. */
  status: "running" | "passed" | "failed" | "technical" | "stopped";
  cause: string | null;
  reason: string | null;
  startedAt: number;
  endedAt: number | null;
  exit: number | null;
  runtime: string | null;
  scriptHash: string | null;
  inputHash: string | null;
  /** Cuma dari output script. Kosong kalau script-nya nggak ngelaporin. */
  progress: { done: number; total: number } | null;
  outputs: { name: string; size: number; hash: string }[];
  stdout?: string;
  stderr?: string;
}

export interface Backup {
  id: string;
  taskId: string;
  stage: string;
  briefVersion: number;
  label: string;
  auto: boolean;
  at: number;
  files: { path: string; size: number; hash: string }[];
  size: number;
  /** Kapan salinannya terakhir dicek ulang dan cocok. */
  verifiedAt: number | null;
  error: string | null;
}

export interface CheckRow {
  id: string;
  label: string;
  /** "ask": bisa, tapi nunggu izin owner waktu dipakai. "unknown": belum bisa dibuktiin. */
  state: "ok" | "missing" | "ask" | "unknown";
  note: string;
  required: boolean;
}

export interface Preflight {
  at: number;
  role: string;
  rows: CheckRow[];
}

/** Kenapa tahap ketahan, dan apa yang paling sedikit perlu dilakuin owner. */
export interface Block {
  kind: "technical";
  stage: string;
  cause: string;
  what: string;
  need: string;
  /** Sidik jari kondisinya. Kalau dicoba lagi dan masih sama, model nggak dipanggil. */
  key: string;
  count: number;
  /** Peran lain yang alatnya cukup buat tahap ini. */
  others: string[];
  at: number;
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
  /** Dibawa dari task ini, dan buktinya udah dicek ulang. */
  from?: string;
}

export interface Correction {
  stage: string;
  /** Cuma "fix" yang ngabisin jatah revisi. "evidence" minta bukti, "technical" berarti alatnya yang bermasalah. */
  kind: "fix" | "evidence" | "technical";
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

/** File atau acuan dari task lama, dicocokin sama kondisi sekarang. */
export interface HeritageFile {
  path: string;
  name: string;
  kind: Artifact["kind"] | "reference";
  hash: string | null;
  /** "unchecked": ada, tapi app nggak punya pembanding atau belum boleh buka. */
  state: "same" | "changed" | "missing" | "unchecked";
  note: string;
  stage: string | null;
  media: string;
}

/** Yang dibawa dari task lama. Isinya catatan, bukan izin, dan task lamanya nggak berubah. */
export interface Heritage {
  taskId: string;
  title: string;
  state: State;
  request: string;
  goal: string;
  briefVersion: number;
  at: number;
  review: { headline: string; summary: string; at: number } | null;
  files: HeritageFile[];
  /** Kriteria yang dulu lulus. `ok` cuma kalau buktinya masih cocok. */
  passed: { id: string; text: string; evidence: EvidenceKind; note: string; by: Lane; ok: boolean; why: string }[];
  open: { id: string; text: string; status: "fail" | "untested"; note: string }[];
  done: { title: string; role: string; report: string }[];
  left: { title: string; role: string }[];
  problems: string[];
  /** Aksi nyata yang udah kejadian, supaya nggak diulang. */
  ran: string[];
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
  /** Gambar yang udah pernah dikirim ke tiap sesi AI, supaya nggak dikirim dua kali dan nggak ada yang kelewat. */
  shown?: Record<string, { session: string; names: string[] }>;
  /** Task lanjutan: apa yang dibawa dari task sebelumnya. */
  parent?: Heritage | null;
  /** Disisihin owner. Bukan persetujuan, dan bukan pembatalan. */
  archivedAt?: number | null;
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
  /** Berapa kali ketahan karena alat, bukan karena hasil kerjanya. */
  techRound?: number;
  block?: Block | null;
  preflight?: Record<string, Preflight>;
  proofs?: Record<string, Proof>;
  /** Dijeda owner, beda dari berhenti karena dihentiin. */
  paused?: boolean;
  checkpoint?: { at: number; stage: string | null; files: { path: string; hash: string | null }[] } | null;
  /** Tiap perubahan jatah revisi, sama alasannya. */
  budget?: { at: number; from: number; to: number; reason: string }[];
  /** Permintaan owner yang belum diproses ChatGPT. */
  note: string | null;
  ownerNotes: string[];
  decision: { kind: "full" | "partial"; text: string; at: number } | null;
  coordinatorSession: string | null;
  usage: Record<string, Usage>;
  pauseNext: boolean;
  /** Perubahan scope dari owner, nunggu langkah sekarang selesai. */
  scope?: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineEvent {
  id: number;
  /** Id obrolan atau id task. */
  taskId: string;
  lane: Lane;
  kind: "message" | "tool" | "image" | "audio" | "brief" | "review" | "proposal" | "art_direction" | "error" | "internal" | "task" | "decision"
    | "progress" | "permit" | "status" | "intent" | "run";
  text: string;
  at: number;
  meta?: EventMeta;
}

export type MessageType = "assignment" | "correction" | "progress" | "step" | "result" | "review" | "question" | "answer" | "permit" | "blocked" | "note" | "scope" | "brief";

/** Siapa ngomong ke siapa, soal apa, dan di chat peran mana ini ditampilin. Isinya tetap satu event, jadi nggak ada salinan. */
export interface EventMeta {
  /** Peran yang chat-nya nampilin event ini. */
  room: string | null;
  from: Lane;
  to: Lane;
  type: MessageType;
  taskId: string | null;
  stage: string | null;
  attempt: number | null;
  topic: string | null;
  /** Obrolan asal pekerjaannya. */
  threadId: string | null;
  artifacts: string[];
  /** Cuma buat pesan yang dikirim ke peran lain. */
  status: "sent" | "delivered" | "failed" | null;
  /** Gambar yang ikut dikirim ke penerimanya. */
  images?: string[];
  /** Output teknis yang aman ditampilin, udah disensor. */
  detail?: string;
}

/** Yang dihitung sebagai pesan penting di chat peran, dan di chat utama. */
export const ALERT_ROOM: MessageType[] = ["result", "permit", "blocked"];
export const ALERT_MAIN: MessageType[] = ["review", "brief", "blocked"];
/** Pesan koordinasi antar-AI, tanpa langkah teknisnya. */
export const COORDINATION: MessageType[] = ["assignment", "correction", "result", "review", "question", "answer", "blocked", "note", "scope"];

export interface ProgressItem {
  text: string;
  status: "done" | "active" | "todo";
}

export type RoleState = "available" | "thinking" | "working" | "reviewing" | "permission" | "paused" | "blocked" | "offline";
export const ROLE_STATE: Record<RoleState, string> = {
  available: "Available", thinking: "Thinking", working: "Working", reviewing: "Reviewing", permission: "Waiting for permission", paused: "Paused", blocked: "Blocked", offline: "Offline",
};

/** Kondisi satu peran, dihitung dari eksekusi yang beneran hidup, bukan dari status task. */
export interface Activity {
  state: RoleState;
  /** Aktivitas terakhir, atau alasan kenapa nunggu. */
  note: string;
  since: number | null;
  /** Kapan terakhir ada kabar dari prosesnya. */
  heard: number | null;
  task: { id: string; title: string; topic: string | null; stage: string; stageTitle: string; attempt: number } | null;
  /** Obrolan tempat kejadiannya, kalau lagi ngerjain sesuatu. */
  threadId: string | null;
  unread: number;
}

/** Satu eksekusi yang lagi hidup di proses ini. Hilang kalau app mati. */
export interface Run {
  role: string;
  taskId: string;
  stage: string | null;
  kind: "plan" | "work" | "review";
  since: number;
  heard: number;
  what: string;
}

export type AccessLevel = "read" | "create" | "write" | "ask" | "none";
export type AccessTerm = "once" | "task" | "session" | "always";
export const LEVEL_LABEL: Record<AccessLevel, string> = { read: "Read Only", create: "Read & Create", write: "Read & Write", ask: "Ask Every Time", none: "No Access" };

/** Izin owner buat satu folder. Nggak nambah kemampuan tool peran mana pun. */
export interface Trust {
  id: string;
  path: string;
  label: string;
  level: AccessLevel;
  term: AccessTerm;
  taskId: string | null;
  session: string | null;
  /** Berlaku juga buat subfolder. */
  deep: boolean;
  /** Kosong berarti semua peran. */
  roles: string[] | null;
  at: number;
  usedAt: number | null;
  usedBy: string | null;
}

/** Hasil nyoba baca folder beneran. Beda dari izin yang disimpan app. */
export interface Probe {
  state: "ok" | "denied" | "missing" | "cloud" | "error";
  note: string;
  at: number;
}

export interface TrustRow extends Trust {
  /** Folder kerja app sendiri, nggak bisa dicabut. */
  fixed: boolean;
  vault: boolean;
  probe: Probe | null;
}

export interface AccessView {
  rows: TrustRow[];
  recommended: { path: string; label: string; level: AccessLevel; why: string }[];
}

export interface AccessEntry {
  id: number;
  at: number;
  role: string;
  taskId: string | null;
  op: string;
  path: string;
  verdict: "allow" | "ask" | "deny" | "grant" | "revoke";
  /** Siapa yang nentuin: kebijakan app, kemampuan peran, macOS, atau sandbox provider. */
  by: "policy" | "role" | "secret" | "macos" | "provider" | "owner";
  note: string;
}

/** Satu permintaan folder, mewakili semua file di dalamnya. */
export interface FolderAsk {
  path: string;
  options: { path: string; label: string }[];
  level: "read" | "create" | "write";
  /** Berapa file yang nunggu jawaban ini. */
  files: string[];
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
  /** Chat permanen punya satu peran. */
  role?: string;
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
  /** Keputusan lama yang digantiin, dan alasannya. */
  replaces?: string | null;
  replacedBy?: string | null;
  reason?: string | null;
}

export type ActionKind = "studio" | "upload" | "credit" | "blender" | "play" | "save" | "cloud" | "file" | "folder" | "run" | "other";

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
  folder?: FolderAsk;
  run?: RunAsk;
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
  /** Jawaban yang lagi ditulis, dan pesan yang masih antre per obrolan. */
  chats: { threadId: string; lane: Lane }[];
  waiting: Record<string, number>;
  /** Obrolan utama dengan ChatGPT. */
  main: string;
  team: Record<string, Activity>;
  /** Pesan penting yang belum dibaca, per obrolan. */
  unread: Record<string, number>;
  run: Run | null;
  access: AccessView;
  runner: { ops: OpInfo[]; grants: RunGrant[]; isolation: { ok: boolean; note: string } | null };
  /** Eksekusi lokal terakhir, tanpa isi output-nya. */
  runs: RunRecord[];
  backups: Omit<Backup, "files">[];
  /** Folder dan situs yang boleh jadi sumber gambar. */
  folders: string[];
  hosts: string[];
  memory: MemoryStatus & { conflicts: Conflict[]; excluded: string[]; proposals: number };
}

/** Kondisi satu gambar yang disebut di pesan. */
export type Picture =
  | { state: "ready"; media: string; name: string; path: string | null }
  | { state: "locked"; folders: { path: string; label: string }[] }
  | { state: "remote"; host: string }
  | { state: "cloud" | "denied"; path: string }
  | { state: "missing"; path: string }
  | { state: "blocked"; why: string };

export const RUNNING: State[] = ["briefing", "working", "reviewing"];
export const WAITING: State[] = ["brief_ready", "result_ready", "reconcile", "failed"];
export const MAX_AUTO_REVISIONS = 2;
export const MAX_IMAGES = 10;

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

/** Bagian di Project Memory. Catatan yang nggak cocok ke mana pun masuk "other". */
export const CATEGORIES = [
  { id: "overview", name: "Project Overview" },
  { id: "art", name: "Art Direction" },
  { id: "monsters", name: "Monsters" },
  { id: "map", name: "Map & Environment" },
  { id: "fishing", name: "Fishing" },
  { id: "economy", name: "Economy" },
  { id: "gameplay", name: "Gameplay & FTUE" },
  { id: "audio", name: "Audio" },
  { id: "other", name: "Lainnya" },
] as const;

export interface MemorySource {
  id: string;
  label: string;
  kind: "vault" | "folder" | "chat" | "task" | "import";
  path: string | null;
  state: "connected" | "waiting" | "denied" | "missing";
  note: string;
  docs: number;
  /** Folder aset yang isinya cuma dicatat namanya. */
  packs: number;
  /** Masih di iCloud, belum kebaca. */
  cloud: number;
  errors: number;
}

export interface MemoryStatus {
  sources: MemorySource[];
  busy: boolean;
  indexedAt: number | null;
  /** Bukti terakhir kalau isi Vault beneran bisa dicari. */
  verified: { doc: number; title: string; at: number } | null;
  error: string | null;
}

export interface MemoryDoc {
  id: number;
  kind: "vault" | "report" | "files" | "chat" | "task" | "import";
  source: string;
  title: string;
  path: string;
  date: number;
  state: "ready" | "cloud" | "error";
  excluded: boolean;
}

export interface Conflict {
  id: string;
  about: string;
  a: { doc: number; says: string };
  b: { doc: number; says: string };
  by: string;
  at: number;
  status: "open" | "resolved";
  choice: string | null;
}

/** Satu paket memory yang beneran dikirim ke satu peran. */
export interface ContextPack {
  id: string;
  role: string;
  threadId: string;
  taskId: string | null;
  at: number;
  query: string;
  topics: string[];
  items: { doc: number; title: string; heading: string; date: number; why: string; kind: MemoryDoc["kind"] }[];
  /** Cocok, tapi isinya belum kebaca. */
  away: { doc: number; title: string }[];
  chars: number;
  text: string;
}

export interface MemoryFact {
  id: number;
  kind: "milestone" | "todo" | "decision";
  text: string;
  code: string | null;
  date: number;
  doc: number;
  path: string;
  heading: string;
  data: { state?: string[]; paths?: string[]; rollback?: string; summary?: string; section?: string; topics?: string[] };
}

/** Usulan tambahan buat catatan di Vault. App nggak pernah nulisnya sendiri. */
export interface NoteProposal {
  id: string;
  taskId: string;
  title: string;
  /** Path relatif di Vault. */
  path: string;
  /** Catatannya belum ada di Vault. */
  isNew: boolean;
  after: string[];
  add: string[];
  at: number;
  status: "open" | "dismissed";
}

/** Ringkasan obrolan panjang, ditulis ChatGPT dan dipakai lagi di sesi baru. */
export interface ThreadNote {
  summary: string;
  open: string[];
  upTo: number;
  at: number;
}

export interface ChatPreview {
  via: "codex" | "claude";
  id: string;
  title: string;
  at: number;
  messages: number;
  /** Potongan yang nyebut topik proyek ini. Cuma ini yang diimpor. */
  relevant: number;
  /** Yang isinya udah ada di memory. */
  same: number;
  skipped: number;
  counts: Record<"milestone" | "decision" | "todo" | "file", number>;
  samples: string[];
  topics: string[];
  /** Cuma sebagian pesan terbaru yang dibaca, karena chat-nya kepanjangan. */
  partial: boolean;
}

/** Label yang bedain jeda, blokir, dan berhenti. "Dijeda" cuma muncul kalau prosesnya beneran udah nggak ada. */
export function stateLabel(t: Task, s: Pick<Snapshot, "activeTaskId" | "run">): string {
  const alive = s.activeTaskId === t.id;
  if (t.state === "stopped") return alive ? "Lagi berhenti" : t.paused ? "Dijeda" : "Berhenti";
  if (t.pauseNext) return alive && s.run ? "Nunggu langkah ini selesai, lalu dijeda" : "Jeda diminta";
  if (t.block && ["held", "failed"].includes(t.state)) return "Terblokir";
  return STATE_LABEL[t.state];
}

export type Rung = "reported" | "available" | "verified" | "reviewed" | "accepted";
export const RUNG_LABEL: Record<Rung, string> = { reported: "Dilaporin worker", available: "Buktinya ada", verified: "Dicek app", reviewed: "Direview AD", accepted: "Diterima owner" };

/** Sejauh mana satu kriteria udah dibuktiin. Tiap anak tangga dihitung sendiri, nggak otomatis naik. */
export function rungs(t: Task, criterion: string): Rung[] {
  const c = t.brief?.criteria.find((x) => x.id === criterion);
  const stages = t.stages.filter((s) => s.criteria.includes(criterion));
  const check = t.checks[criterion];
  const proof = t.proofs?.[criterion];
  const out: Rung[] = [];
  if (stages.some((s) => s.report)) out.push("reported");
  if (proof ? proof.state !== "missing" : !c?.verify && t.artifacts.some((a) => stages.some((s) => s.id === a.stage && s.attempt === a.attempt))) out.push("available");
  if (proof?.state === "verified") out.push("verified");
  if (check && check.by === COORDINATOR && check.status !== "untested" && !check.stale) out.push("reviewed");
  if (t.decision?.kind === "full" || (check?.by === "lu" && check.status === "pass")) out.push("accepted");
  return out;
}

export type NeedGroup = "permission" | "brief" | "result" | "technical";
export const NEED_GROUP: Record<NeedGroup, string> = { permission: "Izin eksekusi", brief: "Persetujuan brief", result: "Review hasil", technical: "Kendala teknis" };

/** Satu keputusan yang beneran masih nunggu owner. */
export interface Need {
  key: string;
  group: NeedGroup;
  taskId: string;
  threadId: string;
  title: string;
  role: string;
  kind: string;
  why: string;
  at: number;
  actionId?: string;
}

/** Dihitung dari kondisi sekarang, jadi yang udah selesai, dibatalin, atau diarsipin otomatis nggak ikut. */
export function needs(s: Pick<Snapshot, "tasks" | "actions" | "activeTaskId">): Need[] {
  const out: Need[] = [];
  for (const a of s.actions) {
    const t = s.tasks.find((x) => x.id === a.taskId);
    // Izin cuma berlaku selama proses yang mintanya masih hidup.
    if (a.status !== "pending" || !t || s.activeTaskId !== t.id) continue;
    out.push({ key: a.id, group: "permission", taskId: t.id, threadId: t.threadId, title: t.title, role: a.role, kind: "Nunggu izin", why: a.claim?.summary ?? a.tool, at: a.createdAt, actionId: a.id });
  }
  for (const t of s.tasks) {
    if (t.archivedAt) continue;
    const add = (group: NeedGroup, key: string, role: string, kind: string, why: string, at: number) =>
      out.push({ key: `${t.id}:${key}`, group, taskId: t.id, threadId: t.threadId, title: t.title, role, kind, why, at });
    const stuck = t.stages.find((x) => x.id === t.block?.stage) ?? t.stages.find((x) => x.status === "blocked") ?? t.stages.find((x) => x.status === "pending");
    const who = stuck?.role ?? COORDINATOR;
    if (t.state === "brief_ready") add("brief", `brief:${t.briefVersion}`, COORDINATOR, `Brief v${t.briefVersion} siap dicek`, t.brief?.goal ?? "", t.briefs.at(-1)?.at ?? t.updatedAt);
    if (t.state === "result_ready") {
      const n = tally(t);
      const left = [n.fail && `${n.fail} gagal`, n.untested && `${n.untested} belum diuji`].filter(Boolean).join(", ");
      add("result", `result:${t.briefVersion}:${t.reviews.length}`, t.stages.findLast((x) => x.attempt > 0)?.role ?? COORDINATOR, "Hasil siap direview", [t.reviews.at(-1)?.headline.replace(/([^.!?])$/, "$1."), left && `${left[0]!.toUpperCase()}${left.slice(1)}.`].filter(Boolean).join(" "), t.reviews.at(-1)?.at ?? t.updatedAt);
    }
    if (t.state === "reconcile") add("technical", "reconcile", who, "Ada aksi yang perlu dicek", "Aksinya sempat jalan, tapi hasilnya nggak ketahuan. App nggak bakal ngulang sendiri.", t.updatedAt);
    if (t.state === "failed" || (t.state === "held" && t.stages.some((x) => x.status === "blocked"))) add("technical", `block:${t.block?.at ?? t.updatedAt}`, who, t.state === "failed" ? "Gagal di tengah jalan" : "Ketahan", [t.block?.what ?? t.error, t.block?.need].filter(Boolean).join(" "), t.block?.at ?? t.updatedAt);
    // Yang dihentiin atau dijeda owner itu pilihan owner, jadi nggak ditagih.
    if (t.state === "stopped" && t.error) add("technical", "stopped", who, "Berhenti sendiri", `${t.error} Bisa dilanjutin dari tahap yang sama.`, t.updatedAt);
  }
  return out;
}

export type NextKind = "running" | "resume" | "blocked" | "continue" | "decide" | "held" | "check";
export interface Next {
  kind: NextKind;
  /** Kondisinya, dan apa yang bisa dilakuin. Dibaca owner dan ChatGPT. */
  say: string;
}

/** Lanjutan yang masuk akal dari kondisi task sekarang. Selalu ada, jadi "lanjut" nggak pernah mentok di pesan error. */
export function nextStep(t: Task): Next {
  const left = t.stages.filter((x) => !["done", "held"].includes(x.status)).length;
  switch (t.state) {
    case "briefing": case "working": case "reviewing":
      return { kind: "running", say: "Task ini udah jalan atau lagi antre, jadi nggak perlu dilanjutin lagi." };
    case "stopped":
      return { kind: "resume", say: `Task ini ${t.paused ? "dijeda" : "berhenti"}. Lanjutnya dari tahap yang sama, dan aksi yang udah jalan nggak diulang.` };
    case "failed":
      return { kind: "blocked", say: `Task ini gagal di tengah jalan. ${t.block?.what ?? t.error ?? ""}`.trim() };
    case "held":
      return t.stages.some((x) => x.status === "blocked")
        ? { kind: "blocked", say: `Task ini ketahan. ${[t.block?.what ?? t.error, t.block?.need].filter(Boolean).join(" ")}`.trim() }
        : { kind: "held", say: "Desainnya udah lu terima, dan tahap sisanya lu tahan. Lanjutnya lewat brief baru di task yang sama." };
    case "reconcile":
      return { kind: "check", say: "Ada aksi yang sempat jalan tapi hasilnya nggak ketahuan. Cek dulu, baru bisa lanjut." };
    case "brief_ready":
      return { kind: "decide", say: `Brief v${t.briefVersion} nunggu persetujuan lu. Begitu disetujuin, task-nya langsung jalan.` };
    case "result_ready":
      return { kind: "decide", say: `Hasilnya nunggu keputusan lu${left ? `, dan ${left} tahap belum jalan` : ""}. Pilih minta revisi kalau mau dilanjutin.` };
    case "cancelled":
      return { kind: "continue", say: "Task ini udah dibatalkan, jadi nggak dihidupin lagi. Bisa dilanjutin sebagai task baru yang bawa brief, hasil, bukti, dan catatan lamanya." };
    case "done":
      return { kind: "continue", say: "Task ini udah selesai. Kalau mau dikembangin, bikin task lanjutan yang bawa hasil dan catatannya." };
  }
}

/** Task lanjutan yang masih kebuka, supaya nggak dibikin dua kali. */
export const successor = (tasks: Task[], id: string) => tasks.find((t) => t.parent?.taskId === id && !["done", "cancelled"].includes(t.state));
