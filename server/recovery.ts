import type { CheckRow, Backup, Preflight, RunRecord, Task } from "../shared.ts";
import { lacking } from "./preflight.ts";

export type Cause = "technical" | "evidence" | "creative" | "mixed";

export interface Recovery {
  taskId: string;
  title: string;
  done: { id: string; title: string }[];
  /** Tahap yang perlu jalan, termasuk yang bakal diulang. */
  rerun: { id: string; title: string; why: string }[];
  /** Tahap yang alat tesnya belum pernah dikasih. */
  noRun: { id: string; title: string }[];
  before: string[];
  now: Pick<CheckRow, "label" | "state" | "note">[];
  backup: { exists: boolean; note: string; paths: string[] };
  reviews: { stage: string; attempt: number; headline: string; cause: Cause; counted: boolean; quotes: string[] }[];
  budget: { used: number; max: number; restorable: number };
  left: { stages: number; untested: number; failed: number };
}

const INFRA = /backup|cadangan|checksum|terminal|nggak bisa (?:di)?jalan|tidak (?:bisa|dapat) (?:di)?jalan|belum (?:di)?jalan|belum dieksekusi|permission|izin (?:folder|file|akses)|akses (?:folder|file)|tool (?:nggak|tidak)|runtime|dependency|terpasang|icloud|timeout|nggak nyambung/i;
const sentences = (text: string) => text.split(/(?<=[.;!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 8);

/**
 * Usulan pemulihan dari catatan task. Klasifikasinya tebakan dari kata-kata di review, jadi kutipannya
 * ikut ditampilin dan owner yang mutusin. Nggak ada yang berubah sampai owner nyetujuin.
 */
export function recovery(t: Task, runs: RunRecord[], backups: Backup[], preflight: Preflight | null, max: number): Recovery {
  const reviews = t.reviews.filter((r) => !r.stage.includes("/")).map((r) => {
    const fixes = r.corrections.filter((c) => c.kind === "fix");
    const split = fixes.map((c) => {
      const all = sentences(c.instruction);
      return { infra: all.filter((s) => INFRA.test(s)), rest: all.filter((s) => !INFRA.test(s)) };
    });
    const infra = split.flatMap((s) => s.infra);
    const rest = split.flatMap((s) => s.rest);
    const cause: Cause = !fixes.length ? (r.corrections.some((c) => c.kind === "technical") ? "technical" : "evidence") : !infra.length ? "creative" : !rest.length || (INFRA.test(r.headline) && infra.length >= rest.length) ? "technical" : "mixed";
    return { stage: r.stage, attempt: r.attempt, headline: r.headline, cause, counted: fixes.length > 0, quotes: infra.slice(0, 3).map((q) => (q.length > 220 ? `${q.slice(0, 220)}…` : q)) };
  });
  // Review terakhir nggak pernah dijalanin, jadi nggak makan jatah. Yang makan jatah dihitung dari depan.
  const spent = reviews.filter((r) => r.counted).slice(0, t.round);
  const spentKeys = new Set(spent);
  const files = t.stages.filter((s) => s.tools.includes("files") && s.status !== "done");
  const noRun = files.filter((s) => !s.tools.includes("run")).map((s) => ({ id: s.id, title: s.title }));
  const ran = runs.some((r) => ["python", "luau", "node"].includes(r.op) && r.status === "passed");
  const good = backups.find((b) => !b.auto && b.verifiedAt);
  const checks = t.brief?.criteria.map((c) => t.checks[c.id]?.status ?? "untested") ?? [];
  return {
    taskId: t.id, title: t.title,
    done: t.stages.filter((s) => s.status === "done").map((s) => ({ id: s.id, title: s.title })),
    rerun: t.stages.filter((s) => s.status !== "done").map((s) => ({ id: s.id, title: s.title, why: s.report ? "Udah ada hasil, tapi reviewnya belum lolos. Yang diulang cuma bagian yang kurang." : "Belum pernah jalan." })),
    noRun,
    before: [noRun.length && !ran && "Ngejalanin script tes. Worker cuma bisa nulis script-nya.", !good && "Backup asli dengan checksum yang dicek app.", "Cek kemampuan sebelum tahap mulai."].filter((x): x is string => !!x),
    now: preflight?.rows.map((r) => ({ label: r.label, state: r.state, note: r.state === "ask" ? "Butuh izin folder sekali." : r.note })) ?? [],
    backup: { exists: !!good, note: good ? `Backup ${good.id}, ${good.files.length} file.` : "App belum punya backup buat task ini.", paths: [] },
    reviews: reviews.map((r) => ({ ...r, counted: spentKeys.has(r) })),
    budget: { used: t.round, max, restorable: spent.filter((r) => r.cause === "technical" || r.cause === "mixed").length },
    left: { stages: t.stages.filter((s) => s.status !== "done").length, untested: checks.filter((c) => c === "untested").length, failed: checks.filter((c) => c === "fail").length },
  };
}

export const blockedBy = (p: Preflight) => lacking(p).map((r) => `${r.label}: ${r.note || "belum ada"}`);
