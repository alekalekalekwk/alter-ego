import { mkdirSync, writeFileSync } from "node:fs";
import type { Decision, Role, Stage, Task } from "../shared.ts";
import { readArtDirection } from "./art-direction.ts";
import { WORKSPACE } from "./config.ts";
import { criteriaFor } from "./evidence.ts";
import { heritageText } from "./heritage.ts";
import { TOOL_NAMES } from "./plan.ts";
import type { Store } from "./store.ts";

const list = (items: string[], empty = "Nggak ada.") => items.map((i) => `- ${i}`).join("\n") || empty;

/** Keputusan yang berlaku di obrolan ini: dari topik atau obrolannya sendiri, plus yang buat seluruh proyek. */
export function locked(store: Store, threadId: string): Decision[] {
  const topic = store.thread(threadId)?.topic ?? null;
  return store.decisions()
    .filter((d) => d.status === "locked" && (d.project || d.threadId === threadId || (topic !== null && d.topic === topic)))
    .reverse();
}

export function decisionList(items: Decision[]): string {
  return list(items.map((d) => `[${d.id}] ${d.text} (${d.source}, ${new Date(d.at).toISOString().slice(0, 10)})`), "Belum ada keputusan yang dikunci.");
}

/** Brief plus perubahan dari owner, buat dibaca semua peran dengan isi yang sama. */
export function agreedBrief(task: Task): string {
  const b = task.brief!;
  const parts: [string, string][] = [
    ["Tujuan", b.goal],
    ["Lingkup yang disetujui", list(b.scope)],
    ["Batasan", list(b.limits)],
    ["Risiko", list(b.risks)],
    ["Arah visual", b.visual_direction],
    ["Catatan teknis", b.technical_notes],
    ["Semua kriteria selesai", list(b.criteria.map((c) => `[${c.id}] ${c.text} (bukti: ${c.evidence}${c.required ? "" : ", opsional"})`))],
  ];
  if (task.ownerNotes.length) parts.push(["Perubahan dari owner setelah brief disetujui. Kalau beda sama brief, ini yang berlaku", list(task.ownerNotes)]);
  return `# ${b.title} (brief v${task.briefVersion})\n\n${parts.map(([h, t]) => `## ${h}\n\n${t || "Nggak ada."}`).join("\n\n")}`;
}

/** Paket lengkap buat satu worker. Isinya persis yang dikirim, dan owner bisa ngelihatnya. */
export function handoff(store: Store, task: Task, stage: Stage, role: Role, memory = "", able = "", images = 0): string {
  const now = new Map(task.stages.map((s) => [s.id, s.attempt]));
  const files = task.artifacts.filter((a) => a.kind !== "image" && now.get(a.stage) === a.attempt);
  const before = task.stages.filter((s) => s.report && s.id !== stage.id);
  const problems = Object.values(task.checks).filter((c) => c.status === "fail" || (c.status === "untested" && !c.stale));
  const parts: [string, string][] = [
    ["Tahap kamu", `${stage.title}\n\n${stage.instructions}`],
    ["Yang harus diserahin", list(stage.deliverables)],
    ["Kriteria tahap ini", list(criteriaFor(task, stage).map((c) => `[${c.id}] ${c.text}`))],
    ["Alat", list(stage.tools.map((t) => TOOL_NAMES[t]), "Cuma baca.")],
    ...(able ? [["Kemampuan yang barusan dicek app", able] as [string, string]] : []),
    ["Keputusan yang dikunci owner", decisionList(locked(store, task.threadId))],
    ["Ringkasan obrolan yang relevan", task.brief!.context_summary],
    ["Arah visual proyek", readArtDirection()],
    ["File acuan", list(task.brief!.references)],
    ...(images ? [["Gambar dari owner", `${images} gambar ikut dilampirin di pesan ini. Lihat langsung isinya, jangan cuma nebak dari teks.`] as [string, string]] : []),
    ...(task.parent ? [["Dari task sebelumnya", heritageText(task.parent)] as [string, string]] : []),
    ...(memory ? [["Dari catatan proyek", memory.replace(/^#/gm, "##")] as [string, string]] : []),
    ["Hasil tahap sebelumnya", before.map((s) => `### ${s.title} (percobaan ${s.attempt})\n\n${s.report}`).join("\n\n")],
    ["File dari tahap sebelumnya", list(files.map((f) => `${f.name}, sha256 ${f.hash.slice(0, 12)}, tahap ${f.stage} percobaan ${f.attempt}`))],
    ["Yang masih gagal atau belum diuji", list(problems.map((c) => `[${c.criterion}] ${c.status === "fail" ? "Gagal" : "Belum diuji"}: ${c.note}`))],
    ["Batas izin", "Paket ini bukan izin. Setiap aksi yang ngubah Studio, jalanin script Blender, makan kredit, upload, Save, atau Play minta izin owner satu-satu waktu dijalanin. Publish nggak boleh."],
  ];
  const job = stage.note
    ? `## Brief perbaikan\n\n${stage.note}`
    : stage.session ? "## Lanjutan\n\nKerjaan ini sempat kepotong. Cek dulu apa yang udah jadi, lalu lanjutin sisanya. Jangan ngulang aksi yang udah jalan." : "";
  return `${agreedBrief(task)}\n\n${parts.map(([h, t]) => `## ${h}\n\n${t || "Nggak ada."}`).join("\n\n")}${job && `\n\n${job}`}\n\nKamu ${role.name}, ${role.title}. Kerjain tahap "${stage.title}" sekarang.`;
}

export const handoffPath = (task: Task, stage: Stage) => `tasks/${task.id}/serah-terima/v${task.briefVersion}-${stage.id}-${stage.attempt}.md`;

export function saveHandoff(task: Task, stage: Stage, text: string) {
  const path = `${WORKSPACE}/${handoffPath(task, stage)}`;
  mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  writeFileSync(path, text);
}

/** Brief dan review di folder project, biar tetap kebaca di luar app. */
export function writeNotes(task: Task) {
  if (!task.brief) return;
  const dir = `${WORKSPACE}/tasks/${task.id}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/brief.md`, `${agreedBrief(task)}\n\n## Tahap\n\n${list(task.brief.stages.map((s) => `${s.title}: ${s.role}`))}\n`);
  const r = task.reviews.at(-1);
  if (!r) return;
  const checks = task.brief.criteria.map((c) => {
    const k = task.checks[c.id];
    return `[${{ pass: "lulus", fail: "gagal", untested: "belum diuji", na: "tidak berlaku" }[k?.status ?? "untested"]}] ${c.text}${k?.note ? `: ${k.note}` : ""}`;
  });
  writeFileSync(`${dir}/review.md`, `# ${r.headline}\n\n${r.summary}\n\n## Kriteria\n\n${list(checks)}\n`);
}
