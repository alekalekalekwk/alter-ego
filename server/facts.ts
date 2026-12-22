/** Ngurai catatan Markdown jadi potongan, kode batch, tanggal, dan fakta produksi. Nggak ada akses file di sini. */
import { createHash } from "node:crypto";

export const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, mei: 4, may: 4, jun: 5, jul: 6, agu: 7, aug: 7, agt: 7, sep: 8, okt: 9, oct: 9, nov: 10, des: 11, dec: 11 };
const DATE = /\b(20\d\d)-(\d\d)-(\d\d)\b|\b(\d{1,2}) (jan|feb|mar|apr|mei|may|jun|jul|agu|aug|agt|sep|okt|oct|nov|des|dec)[a-z]*(?: (20\d\d))?\b/gi;

/** Tanggal paling baru yang disebut, asal nggak lewat dari `max`. */
export function lastDate(text: string, max: number): number | null {
  let best: number | null = null;
  const year = new Date(max).getFullYear();
  for (const m of text.matchAll(DATE)) {
    const at = m[1] ? new Date(+m[1], +m[2]! - 1, +m[3]!).getTime() : new Date(m[6] ? +m[6] : year, MONTHS[m[5]!.toLowerCase()]!, +m[4]!).getTime();
    if (at <= max && (best === null || at > best)) best = at;
  }
  return best;
}

const NOT_CODE = /^(LOD|PBR|HTTP|UTF|SHA|RGB|UTC|WIB|IPV|HP|FPS|KB|MB|GB|MS|X|Y|Z|JAN|FEB|MAR|APR|MEI|MAY|JUN|JUL|AGU|AUG|SEP|OKT|OCT|NOV|DES|DEC|JAM|HARI|ROBLOX)$/i;
const CODE = /\b([A-Z]{2,6})[ -]?(\d{1,3}(?:\.\d+)*)\b|\b([A-Z][a-z]{3,11})[ _](0\d(?:[._]\d+)*)\b/g;

/** Kode batch, misalnya "AB 01", "AB-01", dan "AB01" jadi satu bentuk. */
export function codesIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(CODE)) {
    const word = m[1] ?? m[3]!;
    if (!NOT_CODE.test(word)) out.add(`${word.toUpperCase()}${(m[2] ?? m[4]!).replace(/_/g, ".")}`);
  }
  return [...out];
}

/** Di pertanyaan, orang sering nulis huruf kecil semua. */
export function codesAsked(text: string): string[] {
  const out = new Set(codesIn(text));
  for (const m of text.matchAll(/\b([a-z]{2,12})[ -]?(\d{1,3}(?:\.\d+)*)\b/gi)) if (!NOT_CODE.test(m[1]!)) out.add(`${m[1]!.toUpperCase()}${m[2]}`);
  return [...out];
}

const SECRETS = [
  /\b(sk|pk|rk|xi|ghp|gho|github_pat|glpat|xox[abps])[-_][A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,
  /_\|WARNING:-DO-NOT-SHARE[^\s]*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /((?:api|open ?cloud|secret|access|private)[ _-]?(?:key|token)|password|kata sandi|x-api-key|bearer|\.ROBLOSECURITY)(["'`*]*\s*[:=]\s*["'`]?|\s+(?=\S{24,}))(?!\s)[^\s"'`,;)]{8,}/gi,
];
/** Kunci dan password dibuang sebelum masuk index, jadi nggak pernah bisa kekirim ke AI. */
export function redact(text: string): string {
  let out = text;
  for (const r of SECRETS) out = out.replace(r, (all, name, sep) => (typeof sep === "string" && typeof name === "string" && r === SECRETS.at(-1) ? `${name}${sep}[disensor]` : "[disensor]"));
  return out;
}

export interface Chunk {
  heading: string;
  text: string;
  date: number;
}

export interface Parsed {
  title: string;
  aliases: string[];
  tags: string[];
  links: string[];
  chunks: Chunk[];
}

const MAX = 1_500;
const list = (s: string | undefined) => (s ?? "").replace(/^\[|\]$/g, "").split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);

export function parse(raw: string, name: string, mtime: number): Parsed {
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  const meta = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(front?.[1] ?? "")?.[1];
  const body = raw.slice(front?.[0].length ?? 0);
  const nameDate = /^\d{4}-\d\d-\d\d/.test(name) ? lastDate(name, mtime + 864e5) : null;
  const chunks: Chunk[] = [];
  const trail: string[] = [];
  let title = "";
  let lines: string[] = [];
  let code = false;
  const flush = () => {
    const text = lines.join("\n").trim();
    lines = [];
    if (!text) return;
    const heading = trail.filter(Boolean).join(" › ");
    for (const part of split(text)) chunks.push({ heading, text: part, date: nameDate ?? lastDate(`${heading}\n${part}`, mtime) ?? mtime });
  };
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    const h = code ? null : /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (!h) {
      lines.push(line);
      continue;
    }
    flush();
    const level = h[1]!.length;
    if (level === 1 && !title) {
      title = h[2]!;
      continue;
    }
    trail.length = level - 1;
    trail[level - 1] = h[2]!;
  }
  flush();
  return {
    title: title || name, aliases: list(meta("aliases")), tags: list(meta("tags")), chunks,
    links: [...new Set([...body.matchAll(/\[\[([^\]|#]+)/g)].map((m) => m[1]!.trim()))],
  };
}

function split(text: string): string[] {
  const out: string[] = [];
  let now = "";
  const add = (piece: string, gap: string) => {
    if (now && now.length + piece.length > MAX) out.push(now), (now = "");
    now += (now && gap) + piece;
  };
  for (const block of text.split(/\n\s*\n/)) {
    let gap = "\n\n";
    for (const p of block.split(/\n(?=\s*(?:[-*] |\d+\. |\|))/)) {
      for (const piece of p.length > MAX ? p.match(new RegExp(`[\\s\\S]{1,${MAX}}(?=\\s|$)|[\\s\\S]{1,${MAX}}`, "g"))! : [p]) {
        add(piece, gap);
        gap = "\n";
      }
    }
  }
  out.push(now);
  return out.map((s) => s.replace(/^\n+|\s+$/g, "")).filter((s) => s.trim());
}

/** Kondisi yang disebut catatannya sendiri. Ini yang ngebedain simpanan cloud, hasil Edit, simulasi, dan yang udah rilis. */
export function conditions(text: string): string[] {
  const out: string[] = [];
  const save = /\bsave\b[^.\n]{0,60}?\bv(\d{3,5})\b/i.exec(text);
  if (save) out.push(`cloud save v${save[1]}`);
  const live = /\b(?:sudah|udah|telah)\s+(?:di-?)?publish|\bpublished\b/i.test(text);
  if (/(belum|tanpa|nggak|tidak|jangan)[^.\n]{0,30}publish/i.test(text)) out.push("belum Publish");
  else if (live) out.push("disebut udah Publish");
  if (/(belum|tanpa)[^.\n]{0,16}\bplay\b|pending play/i.test(text)) out.push("belum dites di Play");
  if (/\bHOLD\b/.test(text)) out.push("HOLD");
  if (/\boffline\b|sintetis|simulasi/i.test(text)) out.push("offline atau simulasi");
  else if (/\bEdit\b/.test(text)) out.push("dicek di Edit");
  if (/\bpending\b/i.test(text)) out.push("ada yang pending");
  return out;
}

export interface Fact {
  kind: "milestone" | "todo" | "decision" | "version";
  text: string;
  code: string | null;
  data: Record<string, unknown>;
}

/** Kalimat yang nyebut keputusan padahal keputusannya belum ada. */
const UNDECIDED = /(belum|bukan|tanpa|butuh|perlu|nunggu|menunggu|untuk|minta|tunggu|kalau|jika|sebelum|setelah|HOLD)[^.]{0,40}(diputus|keputusan|disetujui|approve)|diputus\w+ nanti|^\s*\|/i;
const PATHS = /(?<![\w.])\/Users\/[^\s`"')\]]+/g;
const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

/** Fakta yang ditulis jelas di catatannya. Nggak ada yang ditebak, dan keputusan di sini belum dikunci owner. */
export function factsIn(c: Chunk, log: boolean, places: string[]): Fact[] {
  const out: Fact[] = [];
  const add = (kind: Fact["kind"], text: string, data: Fact["data"] = {}, code: string | null = null) => out.push({ kind, text, data, code });
  const last = c.heading.split(" › ").at(-1) ?? "";
  const first = c.text.split("\n")[0]!;
  const codes = codesIn(`${last}\n${first}`);
  const state = conditions(c.text);
  if (log && (codes.length || last) && c.text.length > 80) {
    const paths = [...new Set(c.text.match(PATHS) ?? [])].map((p) => p.replace(/[.,;]+$/, ""));
    const back = /[^.\n]*\brollback\b[^.\n]*/i.exec(c.text)?.[0] ?? /[^.\n]*\bbackup\b[^.\n]*/i.exec(c.text)?.[0];
    add("milestone", last || clip(first, 90), { state, paths, rollback: back && clip(back, 260), summary: clip(c.text, 420) }, codes[0] ?? null);
  }
  for (const m of c.text.matchAll(/^\s*[-*] \[ \] (.+)$/gm)) add("todo", clip(m[1]!, 320), { section: last });
  if (log) for (const m of c.text.matchAll(/(?:^|[.\n]\s*)((?:Pending|Belum tes|Belum diuji)\b[^.\n]{10,300})/g)) add("todo", clip(m[1]!, 320), { section: last }, codes[0] ?? null);
  for (const line of c.text.split(/\n|(?<=[.!?]) (?=[A-Z])/)) {
    if (line.length > 24 && !UNDECIDED.test(line) && !/\?\s*$|^\s*[-*] \[ \]/.test(line) && /\bkeputusan (?:owner|\d{1,2} )|\bdiputus(?:in|kan)\b|\bowner (?:minta|menunda|approve|menyetujui|mengarahkan)|\b(?:lu|owner) approve|\bdisetujui owner|\bDesain dikunci/i.test(line)) add("decision", clip(line.replace(/^\s*[-*]\s*(\[x\]\s*)?/, ""), 320));
  }
  for (const place of places) {
    const name = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const all = `${last}\n${c.text}`;
    for (const m of all.matchAll(new RegExp(`${name}[ :*]+(?:Team Create )?(?:Save (?:Team Create )?\\*{0,2}v?|\\*{0,2}v)(\\d{3,5})\\b`, "g"))) add("version", place, { version: +m[1]!, quote: clip(all.slice(all.lastIndexOf("\n", m.index) + 1, m.index + 220).split("\n")[0]!, 200) });
  }
  return out;
}
