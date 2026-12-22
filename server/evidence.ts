import type { Action, Artifact, Check, Criterion, EvidenceKind, Review, Stage, Task } from "../shared.ts";

/** Kriteria yang masuk pemeriksaan tahap ini. Tahap terakhir meriksa semuanya. */
export function criteriaFor(task: Task, stage: Stage): Criterion[] {
  const all = task.brief?.criteria ?? [];
  const last = task.stages.every((s) => s.id === stage.id || s.status === "done");
  return last ? all : all.filter((c) => stage.criteria.includes(c.id));
}

const NEED: Record<EvidenceKind, string> = {
  file: "",
  visual: "Belum ada gambar dari versi ini.",
  motion: "Butuh rekaman gerak. Screenshot nggak cukup.",
  audio: "Perlu didengar owner.",
  runtime: "Belum ada bukti dari sesi Play.",
  human: "Perlu dinilai pemain atau owner.",
};

/** Bukti dihitung berlaku cuma kalau berasal dari percobaan terakhir tahapnya. */
function fresh(task: Task): Artifact[] {
  const now = new Map(task.stages.map((s) => [s.id, s.attempt]));
  return task.artifacts.filter((a) => now.get(a.stage) === a.attempt);
}

function proven(task: Task, kind: EvidenceKind, actions: Action[]): boolean {
  if (kind === "file") return true;
  if (kind === "visual") return fresh(task).some((a) => a.kind === "image" || a.kind === "video");
  if (kind === "motion") return fresh(task).some((a) => a.kind === "video");
  // Laporan AI soal Play nggak dihitung. Harus ada aksi Play yang diizinin owner dan tercatat selesai.
  if (kind === "runtime") return actions.some((a) => a.kind === "play" && a.status === "done" && a.briefVersion === task.briefVersion && task.stages.some((s) => s.id === a.stage));
  return false;
}

/**
 * Cocokin penilaian ChatGPT sama bukti yang beneran dipegang app. "Lulus" tanpa bukti yang sesuai
 * jadi "belum diuji", dan penilaian owner nggak ditimpa AI.
 */
export function settle(task: Task, stage: Stage, review: Review, actions: Action[]): Review {
  const checks = criteriaFor(task, stage).map((c): Check => {
    const said = review.checks.find((x) => x.criterion === c.id);
    const old = task.checks[c.id];
    if ((old?.by === "lu" || old?.from) && !old.stale) return old;
    const base = { criterion: c.id, by: "chatgpt", at: review.at };
    // Pemeriksaan app sendiri menang dari penilaian model. Lulus nggak bisa cuma karena worker bilang lulus.
    const proof = c.verify && task.proofs?.[c.id];
    if (c.verify && proof?.state === "failed") return { ...base, status: "fail", note: `Dicek app: ${proof.note}` };
    if (c.verify && proof?.state !== "verified" && said?.status !== "fail") return { ...base, status: "untested", note: proof?.note ?? "App belum meriksa buktinya." };
    // Yang nggak disebut lagi di review tahap berikutnya tetap pakai penilaian lamanya, selama hasilnya belum berubah.
    if (!said && old && !old.stale) return old;
    if (!said) return { ...base, status: "untested", note: "Nggak ada penilaian dari ChatGPT." };
    if (said.status === "pass" && !proven(task, c.evidence, actions)) return { ...base, status: "untested", note: NEED[c.evidence] };
    return { ...base, status: said.status, note: said.note };
  });
  const required = new Set(task.brief?.criteria.filter((c) => c.required).map((c) => c.id));
  const failed = checks.some((c) => c.status === "fail" && required.has(c.criterion));
  const corrections = review.corrections.filter((c) => task.stages.some((s) => s.id === c.stage));
  const verdict = corrections.length ? "revise" : failed || review.verdict === "revise" ? "owner" : review.verdict;
  return { ...review, checks, corrections, verdict };
}

/** Tahap yang ikut basi kalau tahap ini dikerjain ulang. */
export function downstream(stages: Stage[], id: string): Set<string> {
  const out = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of stages) {
      if (!out.has(s.id) && s.needs.some((n) => out.has(n))) {
        out.add(s.id);
        grew = true;
      }
    }
  }
  return out;
}
