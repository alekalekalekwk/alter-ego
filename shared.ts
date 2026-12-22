export type Lane = "lu" | "chatgpt" | "claude" | "app";

export type State =
  | "briefing" // ChatGPT nulis brief
  | "brief_ready" // nunggu lu
  | "crafting" // ChatGPT bikin aset di Blender atau ElevenLabs
  | "building" // Claude ngerjain
  | "reviewing" // ChatGPT ngecek hasil
  | "result_ready" // nunggu lu
  | "done"
  | "stopped"
  | "failed";

export interface Brief {
  title: string;
  summary: string;
  visual_direction: string;
  technical_notes: string;
  deliverables: string[];
  acceptance: string[];
  /** Aset yang dibikin ChatGPT sendiri. */
  assets: string[];
  /** False kalau task-nya cuma bikin aset, tanpa kode atau kerjaan Studio. */
  needs_claude: boolean;
}

export interface Craft {
  report: string;
  /** Path relatif dari folder project. */
  files: string[];
}

export interface Review {
  verdict: "approve" | "revise";
  summary: string;
  /** Buat Claude. */
  issues: string[];
  /** Buat ChatGPT: model 3D dan audio. */
  asset_issues: string[];
}

export interface Task {
  id: string;
  title: string;
  request: string;
  /** Gambar referensi dari user, nama file di data/images. */
  images: string[];
  useStudio: boolean;
  useBlender: boolean;
  useAudio: boolean;
  state: State;
  /** State yang dilanjutin kalau task berhenti atau gagal. */
  resumeState: State | null;
  brief: Brief | null;
  review: Review | null;
  /** Laporan terakhir Claude, dibaca ChatGPT waktu review. */
  report: string | null;
  craft: Craft | null;
  /** Catatan revisi buat Claude (atau brief) yang belum dikerjain. */
  note: string | null;
  /** Catatan revisi aset buat ChatGPT yang belum dikerjain. */
  assetNote: string | null;
  /** Perubahan yang diminta user setelah brief disetujui. Ngalahin brief kalau beda. */
  ownerNotes: string[];
  /** Jumlah revisi otomatis yang udah jalan. */
  round: number;
  directorThread: string | null;
  artistThread: string | null;
  builderSession: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineEvent {
  id: number;
  taskId: string;
  lane: Lane;
  kind: "message" | "tool" | "image" | "audio" | "brief" | "review" | "proposal" | "art_direction" | "error";
  text: string;
  at: number;
}

export type Asker = "chatgpt" | "claude";

export interface Approval {
  id: string;
  taskId: string;
  lane: Asker;
  tool: string;
  detail: string;
  /** Kena biaya atau permanen, jadi nggak bisa diizinin sekaligus. */
  onceOnly: boolean;
}

/** Dipakai sebagai taskId buat isi obrolan. */
export const CHAT = "obrolan";

export interface Chat {
  /** AI yang lagi ngejawab. */
  busy: Asker | null;
}

/** Task yang diusulin ChatGPT di obrolan. User yang mutusin mau dibikin atau nggak. */
export interface Proposal {
  request: string;
  useStudio: boolean;
  useBlender: boolean;
  useAudio: boolean;
}

export interface Snapshot {
  chat: Chat;
  tasks: Task[];
  approvals: Approval[];
  activeTaskId: string | null;
}

export const RUNNING: State[] = ["briefing", "crafting", "building", "reviewing"];
export const MAX_AUTO_REVISIONS = 2;
