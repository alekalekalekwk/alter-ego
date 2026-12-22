import type { Brief, ChatLine, Clip, OldChat, Provider, Review, Role, RoleStatus, Stage, Task, Usage } from "../shared.ts";
import type { ActRequest, Answer } from "./ledger.ts";
import type { OpInput } from "./runner.ts";

/** `id` nyambungin langkah ke hasilnya, `detail` itu isi teknis yang boleh dibuka owner. */
export type Log = (kind: "message" | "tool" | "image" | "audio" | "progress" | "error", text: string, more?: { id?: string; detail?: string }) => void;

export interface RunContext {
  signal: AbortSignal;
  log: Log;
  /** Simpan id percakapan secepatnya, supaya bisa dilanjutin walau gilirannya gagal. */
  remember: (id: string) => void;
  /** Jawaban yang lagi ditulis, buat ditampilin langsung. */
  partial?: (text: string) => void;
  /** Id giliran yang selesai, supaya cabang bisa mulai persis dari situ. */
  turn?: (session: string, id: string) => void;
  usage: (u: Usage, mode: "add" | "set") => void;
  /** Minta izin owner buat satu aksi. Di obrolan selalu ditolak. */
  act: (req: ActRequest) => Promise<Answer>;
  /** Tambahin output ke langkah yang udah dicatat. */
  detail?: (id: string, text: string) => void;
  /** Cek akses file lewat broker. `wait` berarti boleh nunggu owner. Kosong kalau tool-nya bukan tool file. */
  file: (tool: string, input: Record<string, unknown>, wait: boolean, id?: string) => Promise<(Answer & { ask?: boolean }) | null>;
  /** Folder yang kebuka buat peran lewat sandbox Codex. */
  sandbox: (programs: string[]) => Record<string, unknown>;
  /** Siapa yang nolak, kalau output command nunjukin akses ditolak. */
  explain?: (output: string) => string | null;
  /** Jalanin satu operasi lokal. Cuma ada waktu ngerjain tahap, nggak pernah di obrolan. */
  operate?: (input: OpInput) => Promise<string>;
  /** Worker bilang dia ketahan karena alat, bukan karena kerjaannya. */
  stuck?: (what: string, need: string) => void;
  /** Catat hasil aksi yang udah diizinin. */
  done: (callId: string, ok: boolean, result: string) => void;
}

export interface Job {
  task: Task;
  stage: Stage;
  role: Role;
  /** Paket serah terima lengkap. */
  prompt: string;
  images: string[];
}

export interface Outcome {
  report: string;
  /** Path relatif dari folder project. */
  files: string[];
  clips: Clip[];
}

export interface ConsultInput {
  role: Role;
  prompt: string;
  images: string[];
  session: string | null;
}

export interface Worker {
  work(job: Job, ctx: RunContext): Promise<Outcome>;
  consult(input: ConsultInput, ctx: RunContext): Promise<string>;
  /** Cek konektor beneran, tanpa manggil model. */
  status(role: Role): Promise<Omit<RoleStatus, "at">>;
  oldChats(): Promise<OldChat[]>;
  /** Isi chat lama dari yang paling baru, cuma buat dibaca. */
  transcript(id: string, max: number): Promise<{ title: string; at: number; lines: (ChatLine & { at: number })[]; partial: boolean }>;
  adopt(id: string, role: Role): Promise<{ session: string; title: string; lines: ChatLine[] }>;
}

export interface ChatInput {
  text: string;
  images: string[];
  context: string;
  session: string | null;
  /** Sesi yang disalin sampai giliran ini, kalau session kosong. */
  from?: { session: string; turn: string } | null;
}

export interface ChatAnswer {
  reply: string;
  title: string | null;
  topic: string | null;
  consult: { role: string; question: string } | null;
  task: { request: string } | null;
  /** Nomor gambar lama di obrolan yang ikut dikirim ke consult atau task. */
  attach?: number[];
  /** Perintah buat task yang udah ada. App yang ngejalanin dan ngonfirmasi. */
  control?: { action: "pause" | "resume" | "stop"; task: string } | null;
  decisions: { text: string; project: boolean; replaces?: string | null; reason?: string | null }[];
  art_direction: string | null;
  /** Dua sumber memory yang isinya beda. `a` dan `b` nomor sumbernya. */
  conflicts?: { about: string; a: number; a_says: string; b: number; b_says: string }[];
  note?: { summary: string; open: string[] } | null;
}

export interface PlanInput {
  request: string;
  context: string;
  images: string[];
  /** Sesi obrolan yang disalin, supaya ingatannya ikut. */
  chatSession: string | null;
  /** Alasan rencana sebelumnya ditolak app. */
  problems: string[];
}

export interface Coordinator {
  chat(input: ChatInput, ctx: RunContext): Promise<ChatAnswer>;
  plan(task: Task, input: PlanInput, ctx: RunContext): Promise<Brief>;
  review(task: Task, stage: Stage, prompt: string, ctx: RunContext, images: string[]): Promise<Omit<Review, "stage" | "attempt" | "at" | "selfReview">>;
}

export interface Agents {
  coordinator: Coordinator;
  workers: Record<Provider, Worker>;
}
