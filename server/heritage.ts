import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { COORDINATOR, type Heritage, type HeritageFile, type Stage, type Task } from "../shared.ts";
import { type Access, short } from "./access.ts";
import type { Backups } from "./backup.ts";
import { DATA } from "./config.ts";
import { sha256 } from "./files.ts";
import { referencePaths } from "./preflight.ts";
import type { Runner } from "./runner.ts";
import type { Store } from "./store.ts";
import { prove } from "./verify.ts";

const REAL: Record<string, string> = { studio: "Edit Studio", upload: "Upload", credit: "Generate berbayar", blender: "Script Blender", play: "Play", save: "Save", cloud: "Open Cloud" };
const plainStage = (id: string) => id.split("/").at(-1)!;

/**
 * Kumpulin yang bisa dibawa dari task lama. Task lamanya cuma dibaca. Tiap file dicocokin lagi sama
 * kondisinya sekarang, dan bukti yang filenya berubah nggak dianggap lulus.
 */
export async function inherit(t: Task, d: { store: Store; access: Access; runner: Runner; backups: Backups }): Promise<Heritage> {
  const { store, access } = d;
  const work = access.work;
  const files = new Map<string, HeritageFile>();
  const compare = async (f: Omit<HeritageFile, "state" | "note">): Promise<HeritageFile> => {
    if (!existsSync(f.path)) return { ...f, state: "missing", note: "Filenya udah nggak ada." };
    if (!f.hash) return { ...f, hash: await sha256(f.path).catch(() => null), state: "unchecked", note: "Dulu nggak dicatat checksum-nya, jadi nggak ada pembanding." };
    return (await sha256(f.path).catch(() => null)) === f.hash ? { ...f, state: "same", note: "" } : { ...f, state: "changed", note: "Isinya udah beda dari yang dulu." };
  };
  const put = (f: HeritageFile) => void files.set(f.path, f);

  // Yang paling dulu dibawa dari kakeknya, lalu ditimpa versi yang lebih baru.
  for (const f of t.parent?.files ?? []) if (f.kind !== "reference") put(await compare(f));
  for (const a of t.artifacts) {
    const shot = a.source.startsWith("Tangkapan") && a.media;
    put(await compare({ path: shot ? `${DATA}/media/${a.media}` : `${work}/${a.name}`, name: a.name, kind: a.kind, hash: a.hash, stage: plainStage(a.stage), media: a.media }));
  }
  const noted = new Map(t.checkpoint?.files.map((f) => [f.path, f.hash]));
  const own = `${work}/tasks/${t.id}/`;
  for (const path of store.written(t.id)) {
    if (files.has(path) || path.startsWith(own)) continue;
    put(await compare({ path, name: path.startsWith(`${work}/`) ? path.slice(work.length + 1) : short(path), kind: "file", hash: noted.get(path) ?? null, stage: null, media: "" }));
  }

  const last = t.reviews.at(-1);
  const since = last?.at ?? t.updatedAt;
  const refs: HeritageFile[] = [];
  for (const path of [...new Set(referencePaths(t.brief?.references ?? []))]) {
    if (files.has(path)) continue;
    const base = { path, name: short(path), kind: "reference" as const, hash: null, stage: null, media: "" };
    const v = access.check({ role: COORDINATOR, can: [], op: "read", path, taskId: null });
    if (v.verdict !== "allow") refs.push({ ...base, state: "unchecked", note: "Belum bisa dicek, foldernya belum diizinin." });
    else if (!existsSync(path)) refs.push({ ...base, state: "missing", note: "Acuannya udah nggak ada." });
    else refs.push((await stat(path)).mtimeMs > since ? { ...base, state: "changed", note: "Diubah setelah review terakhir." } : { ...base, state: "same", note: "" });
  }

  const bad = (f: HeritageFile) => f.state === "changed" || f.state === "missing";
  const runs = store.runs(t.id, 200);
  const passed: Heritage["passed"] = [];
  const open: Heritage["open"] = [];
  for (const c of t.brief?.criteria ?? []) {
    const k = t.checks[c.id];
    if (k?.status === "na") continue;
    if (k?.status !== "pass" || k.stale) {
      open.push({ id: c.id, text: c.text, status: k?.status === "fail" ? "fail" : "untested", note: k?.note ?? "" });
      continue;
    }
    const stages = t.stages.filter((s) => s.criteria.includes(c.id));
    const mine = [...files.values()].filter((f) => (k.from ? true : stages.some((s) => s.id === f.stage)));
    const why: string[] = [];
    for (const f of [...mine, ...refs]) if (bad(f)) why.push(`${f.name.split("/").at(-1)}: ${f.note}`);
    const blind = refs.filter((f) => f.state === "unchecked").length;
    if (blind) why.push(`${blind} acuan belum bisa dicek karena foldernya belum diizinin.`);
    if (c.evidence === "runtime") why.push("Bukti Play cuma berlaku buat versi Studio waktu itu.");
    const at = stages.at(-1) as Stage | undefined;
    if (c.verify && at && !k.from) {
      if (c.verify.type === "backup") for (const b of store.backups(t.id).filter((x) => !x.auto).slice(0, 1)) await d.backups.verify(b.id).catch(() => {});
      const proof = await prove(t, at, c, { work, runs, backups: store.backups(t.id) });
      if (proof.state !== "verified") why.push(proof.note);
      const run = c.verify.op && runs.find((r) => r.stage === at.id && r.attempt === at.attempt && r.op === c.verify!.op && r.status === "passed");
      if (run) {
        const script = run.script && `${work}/${run.script}`;
        if (script && (!existsSync(script) || (await sha256(script)) !== run.scriptHash)) why.push(`${run.title}: script-nya udah beda.`);
        const now = await d.runner.opReady(run.op);
        if (!now.ok || (run.runtime && now.note !== run.runtime)) why.push(now.ok ? `Runtime-nya beda: dulu ${run.runtime}, sekarang ${now.note}.` : `Runtime-nya nggak ada lagi. ${now.note}`);
      }
    }
    if (c.evidence !== "human" && c.evidence !== "audio" && k.by !== "lu" && !mine.length && !c.verify) why.push("Nggak ada file bukti yang bisa dicocokin.");
    passed.push({ id: c.id, text: c.text, evidence: c.evidence, note: k.note, by: k.by, ok: !why.length, why: [...new Set(why)].join(" ") });
  }
  const said = (s: Stage) => (s.report ?? "").slice(0, 2_500);
  return {
    taskId: t.id, title: t.title, state: t.state, request: t.request, goal: t.brief?.goal ?? "", briefVersion: t.briefVersion, at: Date.now(),
    review: last ? { headline: last.headline, summary: last.summary, at: last.at } : null,
    files: [...files.values(), ...refs], passed, open,
    done: [...t.stages.filter((s) => s.report).map((s) => ({ title: s.title, role: s.role, report: said(s) })), ...(t.parent?.done ?? [])].slice(0, 12),
    left: t.stages.filter((s) => !s.report || s.status !== "done").map((s) => ({ title: s.title, role: s.role })),
    problems: [...new Set([t.block && `${t.block.what} ${t.block.need}`, ...(last?.corrections.map((c) => c.instruction) ?? []), ...open.filter((o) => o.status === "fail").map((o) => `${o.text}: ${o.note}`)].filter((x): x is string => !!x))].slice(0, 12),
    ran: [...(t.parent?.ran ?? []), ...store.actions(t.id).filter((a) => REAL[a.kind] && a.status === "done").map((a) => `${REAL[a.kind]}: ${a.claim?.summary ?? a.tool}`)].slice(-30),
  };
}

const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n") || "Nggak ada.";
const STATE = { same: "masih sama", changed: "SUDAH BERUBAH", missing: "HILANG", unchecked: "belum bisa dicek" };

/** Isi warisan buat dibaca AI. */
export function heritageText(h: Heritage): string {
  const ok = h.passed.filter((p) => p.ok);
  const again = h.passed.filter((p) => !p.ok);
  const parts: [string, string][] = [
    ["Tujuan lamanya", h.goal],
    ["Review terakhir", h.review ? `${h.review.headline}\n\n${h.review.summary}` : ""],
    ["Kriteria yang udah lulus dan buktinya masih cocok", list(ok.map((p) => `[${p.id}] ${p.text} (${p.note})`))],
    ["Dulu lulus, tapi harus diuji ulang", list(again.map((p) => `[${p.id}] ${p.text}. Alasannya: ${p.why}`))],
    ["Belum lulus", list(h.open.map((o) => `[${o.id}] ${o.text} (${o.status === "fail" ? "gagal" : "belum diuji"}${o.note ? `: ${o.note}` : ""})`))],
    ["Kendala yang belum beres", list(h.problems)],
    ["Tahap yang belum kelar", list(h.left.map((s) => `${s.title} (${s.role})`))],
    ["File dan acuan, dicek app barusan", list(h.files.slice(0, 60).map((f) => `${f.path} (${STATE[f.state]}${f.hash ? `, sha256 ${f.hash.slice(0, 12)}` : ""})`))],
    ["Aksi nyata yang udah kejadian, jangan diulang", list(h.ran)],
    ["Laporan tahap lama", h.done.map((s) => `### ${s.title} (${s.role})\n\n${s.report}`).join("\n\n")],
  ];
  return `Ini lanjutan dari task "${h.title}" (${h.taskId}, brief v${h.briefVersion}). Task lamanya tetap ditutup, dan izinnya nggak ikut kebawa.\n\n${parts.filter(([, x]) => x && x !== "Nggak ada.").map(([a, b]) => `#### ${a}\n\n${b}`).join("\n\n")}`;
}
