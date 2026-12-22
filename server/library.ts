import { execFile } from "node:child_process";
import { existsSync, type FSWatcher, readFileSync, statSync, watch } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { CATEGORIES, type MemoryDoc, type MemoryFact, type MemorySource, type MemoryStatus, STATE_LABEL, type Task } from "../shared.ts";
import { DATA } from "./config.ts";
import { BadAction } from "./errors.ts";
import { type Chunk, codesIn, factsIn, parse, redact, sha } from "./facts.ts";
import type { Store } from "./store.ts";

const Category = z.enum(CATEGORIES.map((c) => c.id) as [string, ...string[]]);
const Config = z.strictObject({
  sources: z.array(z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]*$/), kind: z.enum(["vault", "folder"]), label: z.string(), path: z.string().startsWith("/") })).default([]),
  /** Folder di Vault ke kategori. Yang paling panjang menang. */
  folders: z.record(z.string(), Category).default({}),
  /** Kata yang nentuin kategori buat catatan campuran, misalnya log harian. */
  words: z.record(z.string(), z.array(z.string())).default({}),
  topics: z.array(z.strictObject({ name: z.string(), category: Category, aliases: z.array(z.string()).default([]) })).default([]),
  /** Folder yang isinya catatan harian atau laporan batch. */
  logs: z.array(z.string()).default([]),
  places: z.array(z.string()).default([]),
  /** Catatan yang selalu dikasih di awal sesi. `roles` kosong berarti semua. */
  overview: z.array(z.strictObject({ path: z.string(), roles: z.array(z.string()).default([]) })).default([]),
  skip: z.array(z.string()).default([]),
  /** Pesan obrolan yang nggak boleh jadi memory, misalnya prompt buat ngembangin app ini. */
  skipText: z.array(z.string()).default([]),
});
export type MemoryConfig = z.infer<typeof Config>;

const SKIP_DIR = /^(\.|_to_delete$|_tmp|node_modules$|__MACOSX$)/;
const SKIP_FILE = /\.bak|[ _.-]bak[_.-]|^bak_|backup|\bbefore\b|\(conflicted copy/i;
const DOCS = new Set([".md", ".txt"]);
const ASSETS = new Set([".blend", ".fbx", ".glb", ".zip", ".luau", ".lua", ".rbxm", ".rbxmx", ".mp4", ".wav", ".mp3", ".ogg", ".csv", ".json", ".html", ".md", ".sha256"]);
/** Naikin kalau cara nandain catatan berubah, supaya index lama ditandai ulang. */
const RULES = 4;
const MAX_DOC = 600_000;
const MAX_TXT = 60_000;

export interface Topic {
  name: string;
  category: string;
  aliases: string[];
}

interface Doc {
  id: number; source: string; path: string; kind: MemoryDoc["kind"]; title: string; category: string; tags: string;
  mtime: number; size: number; hash: string; state: "ready" | "cloud" | "error"; note: string;
}
export interface Hit extends Doc {
  chunk: number; heading: string; text: string; date: number; chash: string; ccat: string; rank: number;
}

const HIT = "SELECT d.*, c.id AS chunk, c.heading, c.text, c.date, c.hash AS chash, c.category AS ccat";

/** Index lokal. Isinya selalu bisa dibangun ulang dari sumbernya, jadi dipisah dari riwayat app. */
export class Library {
  readonly db: DatabaseSync;
  private config: MemoryConfig = Config.parse({});
  private configAt = -1;
  configError: string | null = null;
  topics: Topic[] = [];
  private byAlias = new Map<string, Topic>();
  private inText: RegExp | null = null;
  private roots = new Map<string, string>();
  private health = new Map<string, { state: MemorySource["state"]; note: string }>();
  private running: Promise<void> | null = null;
  private watchers: FSWatcher[] = [];
  private verified: MemoryStatus["verified"] = null;
  private indexedAt: number | null = null;
  private newest = new Map<string, string>();

  constructor(private store: Store, private changed: () => void = () => {}, path = `${DATA}/memory.db`, private configPath = `${DATA}/memory.json`, private open: (path: string) => boolean = () => true) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        category TEXT NOT NULL, tags TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, state TEXT NOT NULL, note TEXT NOT NULL, UNIQUE (source, path));
      CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, doc INTEGER NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL, date REAL NOT NULL, hash TEXT NOT NULL, category TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chunks_doc ON chunks (doc);
      CREATE INDEX IF NOT EXISTS chunks_hash ON chunks (hash);
      CREATE TABLE IF NOT EXISTS chunk_topics (chunk INTEGER NOT NULL, topic TEXT NOT NULL, weight REAL NOT NULL, PRIMARY KEY (topic, chunk)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS chunk_topics_chunk ON chunk_topics (chunk);
      CREATE TABLE IF NOT EXISTS chunk_codes (chunk INTEGER NOT NULL, code TEXT NOT NULL, PRIMARY KEY (code, chunk)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS chunk_codes_chunk ON chunk_codes (chunk);
      CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY AUTOINCREMENT, doc INTEGER NOT NULL, chunk INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, code TEXT, date REAL NOT NULL, category TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS facts_kind ON facts (kind, date);
      CREATE TABLE IF NOT EXISTS links (doc INTEGER NOT NULL, target TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(title, heading, text, tokenize = "unicode61 remove_diacritics 2");
    `);
    this.indexedAt = Number(this.meta("indexedAt")) || null;
    this.reloadConfig();
    this.loadVersions();
  }

  private meta(key: string, value?: string): string | undefined {
    if (value !== undefined) this.db.prepare("INSERT INTO meta VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
    return this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value as string | undefined;
  }

  get settings(): MemoryConfig {
    return this.config;
  }

  /** Folder sumber dari config, dibaca ulang kalau file-nya berubah. */
  sources(): MemoryConfig["sources"] {
    this.reloadConfig();
    return this.config.sources;
  }

  private reloadConfig() {
    const at = existsSync(this.configPath) ? statSync(this.configPath).mtimeMs : 0;
    if (at === this.configAt) return;
    this.configAt = at;
    try {
      this.config = Config.parse(at ? JSON.parse(readFileSync(this.configPath, "utf8")) : {});
      this.configError = null;
    } catch (e) {
      this.configError = `memory.json nggak dipakai: ${e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") : (e as Error).message}`;
    }
    this.loadTopics();
  }

  /** Topik dari konfigurasi, ditambah catatan yang judulnya memang nama topik. */
  private loadTopics() {
    const out = new Map(this.config.topics.map((t) => [t.name.toLowerCase(), t as Topic]));
    const vaults = this.config.sources.filter((s) => s.kind === "vault").map((s) => s.id);
    for (const d of this.db.prepare("SELECT title, path, source, category, tags FROM docs WHERE kind = 'vault'").all() as unknown as Doc[]) {
      const name = basename(d.path, ".md");
      if (!vaults.includes(d.source) || !["monsters", "map"].includes(d.category) || d.path.split("/").length > 2) continue;
      if (/\d| - |\b(audit|kritik|phase|review|laporan|rencana|roadmap|spec|preset|survey|library|prototype)\b/i.test(name)) continue;
      const own: string[] = JSON.parse(d.tags).aliases ?? [];
      const old = out.get(name.toLowerCase()) ?? [...out.values()].find((t) => own.some((a) => a.toLowerCase() === t.name.toLowerCase()));
      if (old) out.set(old.name.toLowerCase(), { ...old, aliases: [...new Set([...old.aliases, name, ...own])].filter((a) => a !== old.name) });
      else out.set(name.toLowerCase(), { name, category: d.category, aliases: [...own, ...(/^The \w{4,}$/.test(name) ? [name.slice(4)] : [])] });
    }
    this.topics = [...out.values()];
    this.byAlias = new Map(this.topics.flatMap((t) => [t.name, ...t.aliases].map((a) => [a.toLowerCase(), t] as const)));
    // Alias pendek cuma berlaku di pertanyaan owner. Di catatan, dua atau tiga huruf bisa berarti banyak hal.
    const words = [...this.byAlias.keys()].filter((a) => a.length > 3).sort((a, b) => b.length - a.length);
    this.inText = words.length ? new RegExp(`(?<![\\p{L}\\d])(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\d])`, "giu") : null;
    const print = sha(JSON.stringify([RULES, this.topics, this.config.words, this.config.folders, this.config.places, this.config.logs]));
    if (this.meta("topics") !== print) {
      if (this.meta("topics") !== undefined) this.retag();
      this.meta("topics", print);
    }
  }

  /** Folder produksi sering punya beberapa versi, misalnya Kit_01 dan Kit_02_1. */
  private loadVersions() {
    this.newest.clear();
    for (const d of this.db.prepare("SELECT DISTINCT source, path FROM docs WHERE kind IN ('report', 'files')").all() as { source: string; path: string }[]) {
      const v = version(d);
      if (v && (this.newest.get(v.family) ?? "") < v.number) this.newest.set(v.family, v.number);
    }
  }

  outdated(d: Pick<Doc, "source" | "path" | "kind">): boolean {
    const v = ["report", "files"].includes(d.kind) ? version(d) : null;
    return v !== null && v.number < this.newest.get(v.family)!;
  }

  topicsIn(text: string, asked = false): Topic[] {
    const out = new Set<Topic>();
    for (const m of (this.inText && text.replace(/[_]+/g, " ").match(this.inText)) ?? []) out.add(this.byAlias.get(m.toLowerCase())!);
    if (asked) for (const w of text.match(/(?<![\p{L}\d])[A-Z][A-Z\d]{1,2}(?![\p{L}\d])/gu) ?? []) if (this.byAlias.has(w.toLowerCase())) out.add(this.byAlias.get(w.toLowerCase())!);
    return [...out];
  }

  private categoryOf(path: string): string {
    const hit = Object.keys(this.config.folders).filter((f) => path === f || path.startsWith(`${f}/`)).sort((a, b) => b.length - a.length)[0];
    return hit ? this.config.folders[hit]! : "other";
  }

  private chunkCategory(doc: string, text: string, topics: Topic[]): string {
    if (doc !== "other") return doc;
    if (topics[0]) return topics[0].category;
    const low = text.toLowerCase();
    let best = ["other", 0] as [string, number];
    for (const [cat, words] of Object.entries(this.config.words)) {
      const n = words.filter((w) => low.includes(w)).length;
      if (n > best[1]) best = [cat, n];
    }
    return best[0];
  }

  // ---- baca sumber ----

  start() {
    void this.refresh().then(() => this.follow());
  }

  stop() {
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }

  private follow() {
    this.stop();
    let wait: NodeJS.Timeout | undefined;
    for (const [id, root] of this.roots) {
      if (this.config.sources.find((s) => s.id === id)?.kind !== "vault") continue;
      try {
        const w = watch(root, { recursive: true }, (_e, name) => {
          if (name && (!DOCS.has(extname(name)) || this.skipped(name))) return;
          clearTimeout(wait);
          wait = setTimeout(() => void this.refresh([id]), 1_500);
        });
        w.on("error", () => {});
        this.watchers.push(w);
      } catch {}
    }
  }

  /** Cuma file yang berubah yang dibaca ulang. */
  refresh(only?: string[]): Promise<void> {
    this.running ??= this.scan(only).finally(() => {
      this.running = null;
      this.changed();
    });
    return this.running;
  }

  private async scan(only?: string[]) {
    this.changed();
    this.reloadConfig();
    this.syncChats();
    const known = new Set(["duo", "task", "import", ...this.config.sources.map((s) => s.id)]);
    for (const { source } of this.db.prepare("SELECT DISTINCT source FROM docs").all() as { source: string }[]) if (!known.has(source)) this.dropWhere("source = ?", source);
    for (const s of this.config.sources) {
      if (only && !only.includes(s.id)) continue;
      if (!this.open(s.path)) {
        // Dicabut owner: berhenti dibaca, dan yang udah kesimpan ikut dibuang dari index.
        this.dropWhere("source = ?", s.id);
        this.roots.delete(s.id);
        this.health.set(s.id, { state: "denied", note: "Aksesnya dicabut di Pengaturan, Izin folder." });
        continue;
      }
      try {
        const root = await realpath(s.path);
        await readdir(root);
        this.roots.set(s.id, root);
        await (s.kind === "vault" ? this.scanDocs(s.id, root, "vault") : this.scanFolder(s.id, root));
        this.health.set(s.id, { state: "connected", note: "" });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        this.health.set(s.id, code === "EPERM" || code === "EACCES"
          ? { state: "denied", note: "macOS belum ngizinin. Buka Pengaturan Sistem, Privasi & Keamanan, File dan Folder, lalu nyalain Duo Studio." }
          : { state: "missing", note: code === "ENOENT" ? "Foldernya nggak ketemu." : (e as Error).message });
      }
    }
    this.loadTopics();
    this.loadVersions();
    this.verified = await this.verify();
    this.indexedAt = Date.now();
    this.meta("indexedAt", String(this.indexedAt));
  }

  private skipped(rel: string): boolean {
    const parts = rel.split(sep);
    return parts.slice(0, -1).some((p) => SKIP_DIR.test(p) || SKIP_FILE.test(p)) || SKIP_FILE.test(parts.at(-1)!) || parts.at(-1)!.startsWith(".")
      || this.config.skip.some((r) => new RegExp(r, "i").test(rel));
  }

  private async walk(root: string, dir = root, depth = 0): Promise<string[]> {
    const out: string[] = [];
    if (depth > 7) return out;
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const rel = relative(root, `${dir}/${e.name}`);
      // Symlink nggak diikutin, jadi index nggak bisa keluar dari folder sumbernya.
      if (e.isDirectory() && !SKIP_DIR.test(e.name) && !this.skipped(`${rel}/x`)) out.push(...(await this.walk(root, `${dir}/${e.name}`, depth + 1)));
      else if (e.isFile() && !this.skipped(rel)) out.push(rel);
    }
    return out;
  }

  private async scanDocs(source: string, root: string, kind: Doc["kind"], files?: string[]) {
    const list = (files ?? (await this.walk(root))).filter((f) => DOCS.has(extname(f).toLowerCase()));
    const cloud = await dataless(root);
    const old = new Map((this.db.prepare("SELECT * FROM docs WHERE source = ? AND kind = ?").all(source, kind) as unknown as Doc[]).map((d) => [d.path, d]));
    for (const path of list) {
      const was = old.get(path);
      old.delete(path);
      const full = `${root}/${path}`;
      const info = await stat(full).catch(() => null);
      if (!info || info.size > MAX_DOC || (extname(path) === ".txt" && info.size > MAX_TXT)) {
        if (was) this.drop(was.id);
        continue;
      }
      const away = cloud.has(full);
      if (was && was.mtime === info.mtimeMs && was.size === info.size && (was.state === "ready" || (was.state === "cloud" && away))) continue;
      if (away) this.placeholder(source, path, kind, info.mtimeMs, info.size, "cloud", "Masih di iCloud.");
      else await this.read(source, root, path, kind);
    }
    for (const d of old.values()) this.drop(d.id);
  }

  /** Folder produksi: laporannya diindeks, aset besarnya cuma dicatat nama dan ukurannya. */
  private async scanFolder(source: string, root: string) {
    const files = await this.walk(root);
    await this.scanDocs(source, root, "report", files);
    const packs = new Map<string, string[]>();
    for (const f of files) {
      const top = f.includes(sep) ? f.split(sep)[0]! : "";
      if (top && ASSETS.has(extname(f).toLowerCase())) packs.set(top, [...(packs.get(top) ?? []), f]);
    }
    const old = new Map((this.db.prepare("SELECT * FROM docs WHERE source = ? AND kind = 'files'").all(source) as unknown as Doc[]).map((d) => [d.path, d]));
    for (const [top, all] of packs) {
      const was = old.get(top);
      old.delete(top);
      const info = await stat(`${root}/${top}`);
      const weight = (f: string) => f.split(sep).length * 4 + [".blend", ".zip", ".fbx", ".glb", ".luau", ".md", ".mp4"].indexOf(extname(f).toLowerCase());
      const main = all.sort((a, b) => weight(a) - weight(b)).slice(0, 60);
      const print = sha(all.join("\n"));
      if (was?.hash === print) continue;
      const sizes = await Promise.all(main.map((f) => stat(`${root}/${f}`).then((i) => i.size, () => 0)));
      const text = `Folder ${root}/${top}, ${all.length} file.\n${main.map((f, i) => `- ${f} (${size(sizes[i]!)})`).join("\n")}`;
      this.save({ source, path: top, kind: "files", title: top.replace(/_/g, " "), category: "other", tags: "{}", mtime: info.mtimeMs, size: 0, hash: print, state: "ready", note: "" }, [{ heading: "Daftar file", text, date: info.mtimeMs }], []);
    }
    for (const d of old.values()) this.drop(d.id);
  }

  private async read(source: string, root: string, path: string, kind: Doc["kind"]) {
    const full = `${root}/${path}`;
    try {
      const raw = redact(await readFile(full, "utf8"));
      const info = await stat(full);
      const name = basename(path, extname(path));
      const parsed = parse(raw, name, info.mtimeMs);
      // Laporan sering cuma berjudul "Validation", jadi nama foldernya ikut dibawa.
      const title = kind === "report" ? `${dirname(path).split(sep).join(" ").replace(/_/g, " ")} ${name}`.replace(/^\. /, "") : parsed.title === name ? name : `${name}${parsed.title.includes(name) ? "" : `: ${parsed.title}`}`;
      this.save(
        { source, path, kind, title, category: kind === "vault" ? this.categoryOf(path) : "other", tags: JSON.stringify({ tags: parsed.tags, aliases: parsed.aliases }), mtime: info.mtimeMs, size: info.size, hash: sha(raw), state: "ready", note: "" },
        parsed.chunks, parsed.links,
      );
    } catch (e) {
      this.placeholder(source, path, kind, 0, 0, "error", (e as Error).message);
    }
  }

  private placeholder(source: string, path: string, kind: Doc["kind"], mtime: number, bytes: number, state: Doc["state"], note: string) {
    const title = path.replace(/\.\w+$/, "").split(sep).join(" ").replace(/_/g, " ");
    this.save({ source, path, kind, title, category: kind === "vault" ? this.categoryOf(path) : "other", tags: "{}", mtime, size: bytes, hash: "", state, note }, [{ heading: "", text: "", date: mtime }], []);
  }

  /** Buka catatan iCloud yang beneran dibutuhin sekarang. Balikin yang berhasil kebaca sebelum batas waktu. */
  async fetch(ids: number[], limit = 6_000): Promise<number[]> {
    const got: number[] = [];
    const jobs = ids.map(async (id) => {
      const d = this.doc(id);
      const root = d && this.roots.get(d.source);
      if (!d || !root || d.state !== "cloud") return;
      await this.read(d.source, root, d.path, d.kind);
      if (this.doc(id)?.state === "ready") got.push(id);
    });
    await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, limit).unref())]);
    if (got.length) this.changed();
    return [...got];
  }

  // ---- obrolan, task, dan impor ----

  private syncChats() {
    const skip = this.config.skipText.map((r) => new RegExp(r, "i"));
    const name = (lane: string) => (lane === "lu" ? "Owner bilang" : `Jawaban ${lane} (klaim AI)`);
    const live = new Set<string>();
    for (const t of this.store.threads()) {
      live.add(t.id);
      const events = this.store.events(t.id).filter((e) => (e.kind === "message" || e.kind === "internal") && e.lane !== "app" && e.text.length > 40 && !skip.some((r) => r.test(e.text)));
      const print = `${events.at(-1)?.id ?? 0}:${events.length}:${t.title}:${t.topic}:${sha(this.config.skipText.join())}`;
      if ((this.db.prepare("SELECT hash FROM docs WHERE source = 'duo' AND path = ?").get(t.id) as { hash?: string } | undefined)?.hash === print) continue;
      const chunks = events.flatMap((e) => parse(redact(e.text), "", e.at).chunks.map((c) => ({ ...c, heading: [name(e.lane), c.heading].filter(Boolean).join(" › "), date: e.at })));
      this.save({ source: "duo", path: t.id, kind: "chat", title: `Obrolan "${t.title}"${t.topic ? ` (${t.topic})` : ""}`, category: "other", tags: "{}", mtime: t.updatedAt, size: 0, hash: print, state: "ready", note: "" }, chunks, []);
    }
    for (const d of this.db.prepare("SELECT id, path FROM docs WHERE source = 'duo'").all() as unknown as Doc[]) if (!live.has(d.path)) this.drop(d.id);
    const tasks = new Set<string>();
    for (const t of this.store.tasks()) {
      if (!t.brief) continue;
      tasks.add(t.id);
      const print = `${t.updatedAt}`;
      if ((this.db.prepare("SELECT hash FROM docs WHERE source = 'task' AND path = ?").get(t.id) as { hash?: string } | undefined)?.hash === print) continue;
      this.save({ source: "task", path: t.id, kind: "task", title: `Task "${t.title}"`, category: "other", tags: "{}", mtime: t.updatedAt, size: 0, hash: print, state: "ready", note: "" }, taskChunks(t), []);
    }
    for (const d of this.db.prepare("SELECT id, path FROM docs WHERE source = 'task'").all() as unknown as Doc[]) if (!tasks.has(d.path)) this.drop(d.id);
  }

  /** Chat lama yang dipilih owner. Potongan yang isinya udah ada nggak disimpan dua kali. */
  addImport(path: string, title: string, chunks: Chunk[]): { added: number; same: number } {
    const old = this.db.prepare("SELECT id FROM docs WHERE source = 'import' AND path = ?").get(path) as { id: number } | undefined;
    if (old) this.drop(old.id);
    const has = this.db.prepare("SELECT 1 FROM chunks WHERE hash = ?");
    const fresh = chunks.filter((c) => !has.get(sha(c.text)));
    this.save({ source: "import", path, kind: "import", title, category: "other", tags: "{}", mtime: chunks.at(-1)?.date ?? Date.now(), size: 0, hash: sha(chunks.map((c) => c.text).join("\n")), state: "ready", note: "" }, fresh, []);
    this.changed();
    return { added: fresh.length, same: chunks.length - fresh.length };
  }

  // ---- tulis index ----

  private save(d: Omit<Doc, "id">, chunks: Chunk[], links: string[]) {
    this.db.exec("BEGIN");
    try {
      const old = this.db.prepare("SELECT id FROM docs WHERE source = ? AND path = ?").get(d.source, d.path) as { id: number } | undefined;
      if (old) this.clear(old.id);
      const { id } = this.db.prepare(`INSERT INTO docs (source, path, kind, title, category, tags, mtime, size, hash, state, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source, path) DO UPDATE SET kind = excluded.kind, title = excluded.title, category = excluded.category, tags = excluded.tags, mtime = excluded.mtime, size = excluded.size, hash = excluded.hash, state = excluded.state, note = excluded.note RETURNING id`)
        .get(d.source, d.path, d.kind, d.title, d.category, d.tags, d.mtime, d.size, d.hash, d.state, d.note) as { id: number };
      for (const [i, c] of chunks.entries()) {
        const { lastInsertRowid } = this.db.prepare("INSERT INTO chunks (doc, heading, text, date, hash, category) VALUES (?, ?, ?, ?, ?, 'other')").run(id, c.heading, c.text, c.date, sha(c.text));
        const chunk = Number(lastInsertRowid);
        this.db.prepare("INSERT INTO fts (rowid, title, heading, text) VALUES (?, ?, ?, ?)").run(chunk, d.title, c.heading, c.text);
        this.tag({ ...d, id }, { ...c, id: chunk }, i === 0);
      }
      for (const l of links) this.db.prepare("INSERT INTO links VALUES (?, ?)").run(id, l);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private tag(d: Doc, c: Chunk & { id: number }, first: boolean) {
    let strong = this.topicsIn(`${d.title}\n${c.heading}\n${d.kind === "vault" && this.isLog(d) ? c.text.slice(0, 90) : ""}`);
    // Obrolan nggak punya judul per bagian. Kalau cuma satu topik yang disebut, berarti itu yang dibahas.
    if (!strong.length && ["chat", "import"].includes(d.kind) && this.topicsIn(c.text).length === 1) strong = this.topicsIn(c.text);
    const weak = this.topicsIn(c.text).filter((t) => !strong.includes(t));
    const put = this.db.prepare("INSERT OR IGNORE INTO chunk_topics VALUES (?, ?, ?)");
    for (const t of strong) put.run(c.id, t.name, 1);
    for (const t of weak) put.run(c.id, t.name, 0.4);
    for (const code of codesIn(`${d.title}\n${c.heading}\n${c.text}`)) this.db.prepare("INSERT OR IGNORE INTO chunk_codes VALUES (?, ?)").run(c.id, code);
    const category = this.chunkCategory(d.category, `${d.title} ${c.heading} ${c.text}`, strong);
    this.db.prepare("UPDATE chunks SET category = ? WHERE id = ?").run(category, c.id);
    if (d.state !== "ready" || !["vault", "report", "import"].includes(d.kind)) return;
    // Laporan dihitung satu kejadian per file. Di log, tiap bagiannya kejadian sendiri.
    const log = d.kind === "vault" && this.isLog(d);
    const facts = factsIn(c, log, this.config.places);
    if (d.kind === "report" && first && !/sha256|checksum/i.test(d.path)) facts.unshift(...factsIn({ ...c, heading: d.title }, true, []).filter((f) => f.kind === "milestone"));
    for (const f of facts) {
      this.db.prepare("INSERT INTO facts (doc, chunk, kind, text, code, date, category, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(d.id, c.id, f.kind, f.text, f.code, c.date, category, JSON.stringify({ ...f.data, topics: strong.map((t) => t.name) }));
    }
  }

  isLog(d: Pick<Doc, "kind" | "path">): boolean {
    return d.kind === "report" || this.config.logs.some((l) => d.path === l || d.path.startsWith(`${l}/`));
  }

  private retag() {
    this.db.exec("BEGIN; DELETE FROM chunk_topics; DELETE FROM chunk_codes; DELETE FROM facts;");
    for (const d of this.db.prepare("SELECT * FROM docs").all() as unknown as Doc[]) {
      const doc = { ...d, category: d.kind === "vault" ? this.categoryOf(d.path) : d.category };
      if (doc.category !== d.category) this.db.prepare("UPDATE docs SET category = ? WHERE id = ?").run(doc.category, d.id);
      const chunks = this.db.prepare("SELECT id, heading, text, date FROM chunks WHERE doc = ? ORDER BY id").all(d.id) as unknown as (Chunk & { id: number })[];
      chunks.forEach((c, i) => this.tag(doc, c, i === 0));
    }
    this.db.exec("COMMIT");
  }

  private clear(doc: number) {
    const inner = "(SELECT id FROM chunks WHERE doc = ?)";
    for (const t of ["chunk_topics", "chunk_codes"]) this.db.prepare(`DELETE FROM ${t} WHERE chunk IN ${inner}`).run(doc);
    this.db.prepare(`DELETE FROM fts WHERE rowid IN ${inner}`).run(doc);
    for (const t of ["facts", "links", "chunks"]) this.db.prepare(`DELETE FROM ${t} WHERE doc = ?`).run(doc);
  }

  private drop(id: number) {
    this.clear(id);
    this.db.prepare("DELETE FROM docs WHERE id = ?").run(id);
  }

  private dropWhere(where: string, ...args: string[]) {
    for (const { id } of this.db.prepare(`SELECT id FROM docs WHERE ${where}`).all(...args) as { id: number }[]) this.drop(id);
  }

  dropImport(id: number) {
    if (this.doc(id)?.kind !== "import") throw new BadAction("Itu bukan hasil impor.");
    this.drop(id);
  }

  // ---- baca index ----

  doc(id: number): Doc | undefined {
    return this.db.prepare("SELECT * FROM docs WHERE id = ?").get(id) as unknown as Doc | undefined;
  }

  byKey(key: string): Doc | undefined {
    const at = key.indexOf(":");
    return this.db.prepare("SELECT * FROM docs WHERE source = ? AND path = ?").get(key.slice(0, at), key.slice(at + 1)) as unknown as Doc | undefined;
  }

  /** Lokasi asli, cuma buat dokumen yang memang ada di index. */
  file(id: number): { path: string; vault: boolean } | null {
    const d = this.doc(id);
    const root = d && this.roots.get(d.source);
    return root ? { path: `${root}/${d.path}`, vault: d.kind === "vault" } : null;
  }

  facts(kind: string, category: string | null, limit = 120): MemoryFact[] {
    const rows = this.db.prepare(`SELECT f.*, d.path, d.title, d.kind AS source, c.heading FROM facts f JOIN docs d ON d.id = f.doc JOIN chunks c ON c.id = f.chunk
      WHERE f.kind = ?${category ? " AND f.category = ?" : ""} ORDER BY f.date DESC, f.id DESC LIMIT ${limit}`).all(...(category ? [kind, category] : [kind])) as Record<string, any>[];
    return rows.map((r) => ({ id: r.id, kind: r.kind, text: r.text, code: r.code, date: r.date, doc: r.doc, path: ["vault", "report"].includes(r.source) ? r.path : r.title, heading: r.heading, data: JSON.parse(r.json) }));
  }

  docs(category: string, limit = 300): { doc: Doc; date: number; parts: number }[] {
    const rows = this.db.prepare(`SELECT d.*, MAX(c.date) AS date, COUNT(*) AS parts FROM chunks c JOIN docs d ON d.id = c.doc WHERE c.category = ? AND d.kind != 'files' GROUP BY d.id ORDER BY (d.category = ?) DESC, date DESC LIMIT ${limit}`).all(category, category) as Record<string, any>[];
    return rows.map((r) => ({ doc: r as Doc, date: r.date, parts: r.parts }));
  }

  /** Catatan yang nunjuk ke sini, dan yang ditunjuk dari sini. */
  related(id: number): { id: number; path: string }[] {
    const d = this.doc(id);
    if (!d) return [];
    const name = basename(d.path, ".md");
    return this.db.prepare(`SELECT DISTINCT d.id, d.path FROM docs d WHERE d.kind = 'vault' AND d.id != ? AND (
      d.id IN (SELECT doc FROM links WHERE target = ? OR target LIKE ?) OR EXISTS (SELECT 1 FROM links l WHERE l.doc = ? AND (d.path = l.target || '.md' OR d.path LIKE '%/' || l.target || '.md'))) LIMIT 40`)
      .all(id, name, `%/${name}`, id) as { id: number; path: string }[];
  }

  chunksOf(id: number): { heading: string; text: string; date: number }[] {
    return this.db.prepare("SELECT heading, text, date FROM chunks WHERE doc = ? ORDER BY id LIMIT 200").all(id) as unknown as Chunk[];
  }

  hits(where: string, args: (string | number)[], order = "c.date DESC", limit = 80): Hit[] {
    return this.db.prepare(`${HIT}, 0 AS rank FROM chunks c JOIN docs d ON d.id = c.doc WHERE ${where} ORDER BY ${order} LIMIT ${limit}`).all(...args) as unknown as Hit[];
  }

  match(query: string, limit = 160): Hit[] {
    if (!query) return [];
    return this.db.prepare(`${HIT}, bm25(fts, 4.0, 3.0, 1.0) AS rank FROM fts JOIN chunks c ON c.id = fts.rowid JOIN docs d ON d.id = c.doc WHERE fts MATCH ? ORDER BY rank LIMIT ?`).all(query, limit) as unknown as Hit[];
  }

  topicsOf(chunk: number): Map<string, number> {
    return new Map((this.db.prepare("SELECT topic, weight FROM chunk_topics WHERE chunk = ?").all(chunk) as { topic: string; weight: number }[]).map((r) => [r.topic, r.weight]));
  }

  codesOf(chunk: number): string[] {
    return (this.db.prepare("SELECT code FROM chunk_codes WHERE chunk = ?").all(chunk) as { code: string }[]).map((r) => r.code);
  }

  /** Versi simpanan tertinggi yang tercatat per place, dengan catatannya. */
  baseline(): { place: string; version: number; date: number; doc: number; quote: string }[] {
    const rows = this.db.prepare(`SELECT f.text AS place, json_extract(f.json, '$.version') AS version, json_extract(f.json, '$.quote') AS quote, f.date, f.doc FROM facts f JOIN docs d ON d.id = f.doc WHERE f.kind = 'version' AND d.kind != 'import' ORDER BY version DESC, f.date DESC`).all() as { place: string; version: number; date: number; doc: number; quote: string }[];
    return this.config.places.flatMap((p) => rows.find((r) => r.place === p) ?? []);
  }

  status(): MemoryStatus {
    const count = this.db.prepare("SELECT source, state, kind, COUNT(*) AS n FROM docs GROUP BY source, state, kind").all() as { source: string; state: string; kind: string; n: number }[];
    const n = (id: string, ok: (r: (typeof count)[number]) => boolean) => count.filter((r) => r.source === id && ok(r)).reduce((a, r) => a + r.n, 0);
    const source = (id: string, label: string, kind: MemorySource["kind"], path: string | null): MemorySource => ({
      id, label, kind, path, ...(this.health.get(id) ?? (path ? { state: "waiting" as const, note: "Belum dicek." } : { state: "connected" as const, note: "" })),
      docs: n(id, (r) => r.state === "ready" && r.kind !== "files"), packs: n(id, (r) => r.kind === "files"), cloud: n(id, (r) => r.state === "cloud"), errors: n(id, (r) => r.state === "error"),
    });
    return {
      sources: [...this.config.sources.map((s) => source(s.id, s.label, s.kind, s.path)), source("duo", "Obrolan di Duo Studio", "chat", null), source("task", "Task di Duo Studio", "task", null), source("import", "Riwayat yang diimpor", "import", null)],
      busy: this.running !== null, indexedAt: this.indexedAt, verified: this.verified, error: this.configError,
    };
  }

  /** Buktiin nyambung: ambil satu kalimat dari file aslinya, terus harus ketemu lewat pencarian. */
  private async verify(): Promise<MemoryStatus["verified"]> {
    const vault = this.config.sources.find((s) => s.kind === "vault")?.id;
    const d = vault && (this.db.prepare("SELECT * FROM docs WHERE source = ? AND state = 'ready' ORDER BY mtime DESC LIMIT 1").get(vault) as unknown as Doc | undefined);
    const at = d && this.file(d.id);
    if (!d || !at) return null;
    try {
      const words = [...new Set(redact(await readFile(at.path, "utf8")).match(/\p{L}{7,}/gu) ?? [])].slice(-6);
      return words.length && this.match(words.map((w) => `"${w}"`).join(" OR "), 40).some((h) => h.id === d.id) ? { doc: d.id, title: d.path, at: Date.now() } : null;
    } catch {
      return null;
    }
  }
}

function taskChunks(t: Task): Chunk[] {
  const b = t.brief!;
  const parts: [string, string][] = [
    ["Brief", [b.goal, ...b.scope, b.technical_notes].filter(Boolean).join("\n")],
    ...t.stages.filter((s) => s.report).map((s): [string, string] => [`Laporan ${s.title} dari ${s.role} (klaim, percobaan ${s.attempt})`, s.report!]),
    ...t.reviews.slice(-2).map((r): [string, string] => ["Review ChatGPT", `${r.headline}\n${r.summary}`]),
    ["Status", `${STATE_LABEL[t.state]}. Worker terakhir: ${t.stages.findLast((s) => s.attempt)?.role ?? "belum ada"}.${t.decision ? ` Keputusan owner: ${t.decision.text}` : ""}\nFile: ${t.artifacts.map((a) => `${a.name} (sha256 ${a.hash.slice(0, 12)})`).join(", ") || "nggak ada"}`],
  ];
  return parts.filter(([, x]) => x.trim()).map(([heading, text]) => ({ heading, text: redact(text).slice(0, 4_000), date: t.updatedAt }));
}

function version(d: { source: string; path: string }) {
  const m = /^(.+?)_(\d\d(?:_\d+)*)(?:_[A-Za-z]+)?$/.exec(d.path.split(sep)[0]!);
  return m && { family: `${d.source}:${m[1]}`, number: m[2]! };
}

const size = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/** File yang isinya masih di iCloud. Dicek dari penanda sistem, jadi nggak ada yang keunduh. */
function dataless(root: string): Promise<Set<string>> {
  if (process.platform !== "darwin") return Promise.resolve(new Set());
  return new Promise((done) => {
    execFile("/usr/bin/find", [root, "-type", "f", "-flags", "+dataless", "(", "-name", "*.md", "-o", "-name", "*.txt", ")", "-print0"], { maxBuffer: 32e6 }, (_e, out) => done(new Set((out ?? "").split("\0").filter(Boolean))));
  });
}

