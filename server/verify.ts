import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Backup, Criterion, Proof, RunRecord, Stage, Task, VerifySpec } from "../shared.ts";
import { sha256 } from "./files.ts";

/** Parser CSV kecil yang ngerti tanda kutip. */
export function parseCsv(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const text = raw.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((x) => x.trim())) rows.push(row);
      (row = []), (cell = "");
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

/** Masalah di isi CSV. Kosong berarti lolos semua pemeriksaan yang diminta. */
export function csvProblems(raw: string, s: Pick<VerifySpec, "rows" | "key" | "numeric" | "limits" | "phase">): string[] {
  const [head, ...rows] = parseCsv(raw);
  if (!head) return ["File-nya kosong."];
  const out: string[] = [];
  const at = new Map(head.map((h, i) => [h.trim(), i]));
  const wanted = [...new Set([...s.key, ...s.numeric, ...s.limits.map((l) => l.column), ...(s.phase ? [s.phase.column] : [])])];
  const gone = wanted.filter((c) => !at.has(c));
  if (gone.length) return [`Kolom nggak ada: ${gone.join(", ")}.`];
  const get = (r: string[], c: string) => (r[at.get(c)!] ?? "").trim();
  if (s.rows !== null && rows.length !== s.rows) out.push(rows.length < s.rows ? `Kurang ${s.rows - rows.length} kasus: ada ${rows.length} dari ${s.rows}.` : `Kelebihan ${rows.length - s.rows} baris: ada ${rows.length}, harusnya ${s.rows}.`);
  const broken = rows.filter((r) => r.length !== head.length).length;
  if (broken) out.push(`${broken} baris jumlah kolomnya salah.`);
  if (s.key.length) {
    const seen = new Map<string, number>();
    for (const r of rows) {
      const k = s.key.map((c) => get(r, c)).join(" | ");
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    const twice = [...seen].filter(([, n]) => n > 1);
    if (twice.length) out.push(`${twice.length} kasus dobel, misalnya ${twice[0]![0]}.`);
  }
  const num = (v: string) => (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v) ? Number(v) : Number.NaN);
  for (const c of new Set([...s.numeric, ...s.limits.map((l) => l.column), ...(s.phase ? [s.phase.column] : [])])) {
    const bad = rows.filter((r) => !Number.isFinite(num(get(r, c)))).length;
    if (bad) out.push(`Kolom ${c}: ${bad} nilai kosong, NaN, atau bukan angka.`);
  }
  for (const l of s.limits) {
    const over = rows.filter((r) => (l.min !== null && num(get(r, l.column)) < l.min) || (l.max !== null && num(get(r, l.column)) > l.max));
    if (over.length) out.push(`Kolom ${l.column}: ${over.length} nilai di luar batas${l.min !== null ? `, minimal ${l.min}` : ""}${l.max !== null ? `, maksimal ${l.max}` : ""}.`);
  }
  if (s.phase) {
    const most = Math.max(0, ...rows.map((r) => (get(r, s.phase!.column).split(/e/i)[0]!.split(".")[1] ?? "").length));
    if (most < s.phase.decimals) out.push(`Kolom ${s.phase.column} kebulatan: paling banyak ${most} desimal, minimal ${s.phase.decimals}.`);
  }
  return out;
}

const OP: Record<string, string> = { python: "Python", luau: "Luau offline", node: "Node.js" };

interface Facts {
  work: string;
  runs: RunRecord[];
  backups: Backup[];
}

/** Periksa satu kriteria dari file dan catatan app sendiri. Laporan worker nggak dibaca di sini. */
export async function prove(task: Task, stage: Stage, c: Criterion, f: Facts): Promise<Proof> {
  const s = c.verify!;
  const say = (state: Proof["state"], note: string): Proof => ({ criterion: c.id, state, note, stage: stage.id, attempt: stage.attempt, at: Date.now() });
  const mine = f.runs.filter((r) => r.stage === stage.id && r.attempt === stage.attempt);
  if (s.type === "backup") {
    const b = f.backups.find((x) => !x.auto && x.briefVersion === task.briefVersion);
    if (!b) return say("missing", "App nggak nemu backup buat task ini.");
    return b.verifiedAt ? say("verified", `${b.files.length} file disalin dan checksum-nya cocok (backup ${b.id}).`) : say("failed", b.error ?? "Checksum backup belum cocok.");
  }
  if (s.type === "run") {
    const all = mine.filter((r) => r.op === s.op);
    const last = all[0];
    if (!last) {
      const other = mine.find((r) => ["python", "luau", "node"].includes(r.op));
      return say("missing", `Belum ada tes ${OP[s.op ?? ""] ?? s.op} yang kecatat.${other ? ` Tes ${OP[other.op]} nggak bisa gantiin.` : ""}`);
    }
    return last.status === "passed" ? say("verified", `${last.title} selesai dengan exit 0.`) : say("failed", `${last.title}: ${last.reason ?? "gagal"}`);
  }
  const path = s.file ? resolve(f.work, s.file) : "";
  if (!path.startsWith(`${f.work}/`) || !existsSync(path)) return say("missing", `${s.file ?? "File CSV"} nggak ada.`);
  if (statSync(path).size > 50e6) return say("failed", "CSV-nya kegedean buat dicek.");
  const problems = csvProblems(readFileSync(path, "utf8"), s);
  const hash = await sha256(path);
  const from = f.runs.find((r) => r.outputs.some((o) => o.hash === hash));
  // Angka yang lolos tapi nggak ketahuan asalnya tetap disebut, supaya nggak dianggap hasil tes.
  if (!from) problems.push("Isinya nggak cocok sama output eksekusi mana pun yang dicatat app.");
  else if (from.status !== "passed") problems.push(`Eksekusi yang bikin file ini nggak lolos (${from.reason ?? from.status}).`);
  else if (from.script && from.scriptHash && existsSync(resolve(f.work, from.script)) && (await sha256(resolve(f.work, from.script))) !== from.scriptHash) problems.push("Script-nya udah berubah sejak file ini dibuat. Jalanin ulang.");
  return problems.length ? say("failed", problems.join(" ")) : say("verified", `${s.rows ?? "Semua"} kasus lengkap, unik, dan masuk batas. Dari ${OP[from!.op] ?? from!.op}, ${from!.title}.`);
}
