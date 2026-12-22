import { existsSync } from "node:fs";
import type { Artifact, Brief, Check, Review, Stage, State, Task, TimelineEvent } from "../shared.ts";
import { WORKSPACE } from "./config.ts";
import { keep, keepMedia } from "./media.ts";

/** Task dari versi lama: ChatGPT bikin aset, Claude ngerjain kode, dan review-nya satu putusan. */
export function upgradeTask(old: any, events: TimelineEvent[]): Task {
  const b = old.brief;
  const criteria = (b?.acceptance ?? []).map((text: string, i: number) => ({ id: `k${i + 1}`, text, evidence: "file" as const, required: true }));
  const all = criteria.map((c: { id: string }) => c.id);
  const made = (id: string, role: string, title: string, items: string[], report: string | null, session: string | null): Stage => ({
    id, role, title, kind: "design", instructions: b.technical_notes, deliverables: items, criteria: all, needs: [], tools: [],
    status: report ? "done" : "pending", attempt: report ? 1 : 0, report, note: null, session,
  });
  const stages: Stage[] = [];
  const wantsAssets = (old.useBlender || old.useAudio) && b?.assets?.length;
  if (b && wantsAssets) stages.push(made("aset", old.useBlender ? "astra" : "audio", "Bikin aset", b.assets, old.craft?.report ?? null, old.artistThread ?? null));
  if (b && (b.needs_claude !== false || !wantsAssets)) stages.push(made("kode", "claude", "Kerjain kode dan Studio", b.deliverables, old.report ?? null, old.builderSession ?? null));
  for (const s of stages) {
    s.tools = s.role === "claude" ? (old.useStudio ? ["files", "studio_read", "studio_edit"] : ["files"]) : s.role === "astra" ? ["blender"] : ["audio"];
  }
  if (stages.length > 1) stages[1]!.needs = ["aset"];

  const brief: Brief | null = b && {
    title: b.title, goal: b.summary, scope: b.deliverables, limits: [], risks: [], visual_direction: b.visual_direction, technical_notes: b.technical_notes,
    context_summary: old.request, references: [], criteria, stages: stages.map(({ status: _s, attempt: _a, report: _r, note: _n, session: _e, ...plan }) => plan),
  };

  const at = old.updatedAt ?? Date.now();
  const last = stages.at(-1);
  // Versi lama cuma nyimpen satu putusan, jadi nggak dianggap bukti per kriteria.
  const checks: Record<string, Check> = Object.fromEntries(all.map((id: string) => [id, {
    criterion: id, status: "untested", note: "Direview sebelum ada status per kriteria.", by: "app", at,
  }]));
  const reviews: Review[] = old.review && last ? [{
    stage: last.id, attempt: 1, verdict: old.review.verdict === "approve" ? "pass" : "owner",
    headline: old.review.verdict === "approve" ? "Lolos review versi lama" : "Masih ada masalah di review versi lama",
    summary: [old.review.summary, ...[...(old.review.issues ?? []), ...(old.review.asset_issues ?? [])].map((i: string) => `- ${i}`)].join("\n"),
    checks: Object.values(checks), corrections: [], recommendation: { label: "Terima hasil", effect: "Task ditutup. Nggak ada yang diubah di game." },
    selfReview: last.role !== "claude", at,
  }] : [];

  const artifacts: Artifact[] = [];
  const add = (a: Artifact | null) => a && !artifacts.some((x) => x.hash === a.hash) && artifacts.push(a);
  for (const f of old.craft?.files ?? []) {
    if (existsSync(`${WORKSPACE}/${f}`)) add(keep(`${WORKSPACE}/${f}`, { name: f, stage: "aset", attempt: 1, source: "File di folder project" }));
  }
  for (const e of events) {
    if (e.kind === "image" && e.lane !== "lu") add(keepMedia(e.text, { stage: last?.id ?? "aset", attempt: 1, source: `Gambar dari ${e.lane === "claude" ? "Claude" : "ChatGPT"}`, at: e.at }));
  }

  const state = (s: State | "crafting" | "building"): State => (s === "crafting" || s === "building" ? "working" : s);
  return {
    ...old,
    threadId: "", images: old.images ?? [], state: state(old.state), resumeState: old.resumeState && state(old.resumeState),
    briefVersion: brief ? 1 : 0, brief, briefs: brief ? [{ version: 1, brief, at: old.createdAt, approvedAt: old.state === "brief_ready" ? null : old.createdAt }] : [],
    stages, artifacts, checks, reviews, round: old.round ?? 0, evidenceRound: 0, note: old.note ?? null, ownerNotes: old.ownerNotes ?? [],
    decision: old.state === "done" ? { kind: "full", text: "Hasil diterima di versi lama.", at } : null,
    coordinatorSession: old.directorThread ?? null, usage: {}, pauseNext: false,
  };
}
