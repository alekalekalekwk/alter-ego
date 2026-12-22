import type { Asker, Brief, Craft, Review, Task } from "../shared.ts";

/** Brief plus perubahan dari user, buat dibaca Claude dan ChatGPT dengan isi yang sama. */
export function agreedBrief(task: Task): string {
  const notes = (task.ownerNotes ?? []).map((n) => `- ${n}`).join("\n");
  return `${JSON.stringify(task.brief, null, 2)}${
    notes ? `\n\nPerubahan dari pemilik game setelah brief disetujui. Kalau beda sama brief, ini yang berlaku:\n\n${notes}` : ""
  }`;
}

export type Log = (kind: "message" | "tool" | "image" | "audio", text: string) => void;

export type Ask = (
  task: Task,
  lane: Asker,
  request: { tool: string; input: Record<string, unknown>; note?: string; onceOnly?: boolean },
  signal: AbortSignal,
) => Promise<boolean>;

export interface RunContext {
  signal: AbortSignal;
  log: Log;
  /** Simpan id percakapan secepatnya, supaya bisa dilanjutin walau turn-nya gagal. */
  remember: (id: string) => void;
}

export interface Director {
  brief(task: Task, ctx: RunContext): Promise<Brief>;
  craft(task: Task, ctx: RunContext): Promise<Craft>;
  review(task: Task, ctx: RunContext): Promise<Review>;
}

export interface Builder {
  build(task: Task, ctx: RunContext): Promise<string>;
}
