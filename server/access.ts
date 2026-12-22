import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import type { AccessEntry, AccessLevel, AccessTerm, AccessView, Capability, FolderAsk, Probe, Trust, TrustRow } from "../shared.ts";
import { DATA, WORKSPACE } from "./config.ts";
import { BadAction } from "./errors.ts";
import type { Store } from "./store.ts";

const native = (p: string) => realpathSync.native(p);
const HOME = native(homedir());
/** Beda tiap app dibuka. Izin "selama sesi" ikut hangus bareng ini. */
const SESSION = randomUUID();
export const inside = (path: string, root: string) => path === root || path.startsWith(root === sep ? sep : root + sep);
export const short = (path: string) => (inside(path, HOME) ? `~${path.slice(HOME.length)}` : path);

const SYSTEM = /^\/(System|Library|usr|bin|sbin|etc|dev|cores|opt|Applications|private\/(etc|var\/(?!folders\/)))(\/|$)/;
/** Nama yang isinya biasanya rahasia. Izin folder umum nggak pernah ngebuka ini. */
const SECRET = /^(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.codex|\.claude|\.config|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.env(\..+)?|.+\.(env|pem|key|p12|pfx|kdbx|ovpn|keychain(-db)?)|id_(rsa|dsa|ecdsa|ed25519)(\..+)?|(credentials?|secrets?)\.(json|ya?ml|env|ini|toml|txt)|.*(api[_-]?key|access[_-]?token)s?.*\.(txt|json|ya?ml|csv))$/i;
/** Versi yang sama buat sandbox Codex, ditempel di tiap folder yang dibuka. */
const SECRET_GLOBS = ["**/.env", "**/.env.*", "**/*.env", "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/*.kdbx", "**/id_rsa*", "**/id_ed25519*", "**/.ssh/**", "**/.aws/**", "**/credentials.json", "**/secrets.json"];

export interface Ask {
  role: string;
  /** Kemampuan peran di tahap ini. */
  can: Capability[];
  op: "read" | "write";
  path: string;
  taskId: string | null;
}
export type Verdict =
  | { verdict: "allow"; path: string; rule: Trust | null }
  | { verdict: "deny"; path: string; by: AccessEntry["by"]; why: string }
  /** "folder": minta izin satu folder. "file": minta tiap kali. */
  | { verdict: "ask"; path: string; how: "folder" | "file"; why: string; level: FolderAsk["level"] };

/** Lokasi asli, termasuk buat file yang belum ada. Symlink diikutin sampai ujung. */
export function canon(raw: string): string {
  if (!raw.startsWith("/") || raw.includes("\0")) throw new BadAction("Path-nya harus lengkap.");
  const path = resolve(raw);
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return [native(at) === sep ? "" : native(at), ...rest].join(sep) || sep;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || at === sep) throw e;
      rest.unshift(basename(at));
    }
  }
}

/** Folder yang mau dibaca satu tool file Claude, plus jenis aksesnya. */
export function pathsOf(tool: string, input: Record<string, unknown>): { op: Ask["op"]; paths: string[] } | null {
  const at = (v: unknown, base = WORKSPACE) => resolve(base, String(v).replace(/^~(?=\/)/, HOME));
  /** Bagian pola sebelum wildcard pertama. */
  const fixed = (glob: string) => {
    const parts = glob.split("/");
    const n = parts.findIndex((p) => /[*?[{]/.test(p));
    return (n < 0 ? parts.slice(0, -1) : parts.slice(0, n)).join("/") || (glob.startsWith("/") ? "/" : ".");
  };
  if (tool === "Read" && input.file_path) return { op: "read", paths: [at(input.file_path)] };
  if ((tool === "Write" || tool === "Edit") && input.file_path) return { op: "write", paths: [at(input.file_path)] };
  if (tool === "Grep") return { op: "read", paths: [at(input.path ?? ".")] };
  if (tool === "Glob") {
    const base = at(input.path ?? ".");
    return { op: "read", paths: [base, at(fixed(String(input.pattern ?? "")), base)].filter((p, i, all) => all.indexOf(p) === i && (i > 0 || input.path !== undefined || !String(input.pattern).startsWith("/"))) };
  }
  return null;
}

interface Hooks {
  changed: () => void;
  /** Folder yang dipakai Project Memory. */
  sources: () => { label: string; path: string; vault: boolean }[];
  /** Izin buat folder ini baru aja berubah. */
  moved?: () => void;
}

/**
 * Satu-satunya tempat yang mutusin akses file. Yang dicek: peran, kemampuan di tahap itu, jenis akses,
 * lokasi asli, task, dan izin folder dari owner. Izin folder nggak pernah nambah kemampuan tool, dan
 * nggak berlaku buat Studio, upload, kredit, atau Blender.
 */
export class Access {
  private probes = new Map<string, Probe>();
  private touched = new Map<string, number>();
  readonly work = native(WORKSPACE);
  private data = native(DATA);

  constructor(private store: Store, private hooks: Hooks = { changed() {}, sources: () => [] }) {}

  // ---- aturan ----

  rules(): Trust[] {
    const live = (t: Trust) =>
      (t.term !== "session" || t.session === SESSION)
      && (t.term !== "task" || !["done", "cancelled", undefined].includes(this.store.task(t.taskId ?? "")?.state));
    return (this.store.get<Trust[]>("access") ?? []).filter(live);
  }

  private save(rules: Trust[]) {
    this.store.set("access", rules);
    this.hooks.changed();
  }

  private vault(path: string): boolean {
    return this.hooks.sources().some((s) => s.vault && inside(path, real(s.path)));
  }

  /** Aturan yang paling spesifik buat lokasi ini. Kalau foldernya punya aturan per peran, yang dipakai punya peran ini. */
  private ruleFor(path: string, role?: string, taskId?: string | null): Trust | undefined {
    const mine = (r: Trust) => !role || !r.roles || r.roles.includes(role);
    return this.rules()
      .filter((r) => (r.deep ? inside(path, r.path) : path === r.path || dirname(path) === r.path) && (r.term !== "task" || !taskId || r.taskId === taskId))
      .sort((a, b) => b.path.length - a.path.length || Number(mine(b)) - Number(mine(a)) || b.at - a.at)[0];
  }

  /** Alasan sebuah folder nggak boleh jadi folder terpercaya. */
  private refuse(path: string): string | null {
    if (path === sep || inside(HOME, path)) return "Folder itu kelewat luas. Pilih subfolder yang beneran dipakai.";
    if (inside(path, this.data) || inside(path, `${dirname(this.data)}/backups`)) return "Itu data internal Duo Studio.";
    if (SYSTEM.test(`${path}/`) || inside(path, `${HOME}/Library`)) return "Itu folder sistem.";
    if (this.secret(path)) return "Folder itu bisa berisi kunci atau password.";
    return null;
  }

  /** Hasil yang udah diterima owner di folder ini. Script nggak boleh nimpa. */
  acceptedIn(folder: string): string[] {
    return this.store.tasks().filter((t) => t.decision).flatMap((t) => t.artifacts.map((a) => resolve(this.work, a.name))).filter((p) => inside(p, folder));
  }

  isSecret(path: string): boolean {
    return this.secret(path);
  }

  private secret(path: string): boolean {
    const own = inside(path, this.work) ? path.slice(this.work.length + 1) : inside(path, HOME) ? path.slice(HOME.length + 1) : path;
    const parts = own.split(sep).filter(Boolean);
    return parts.some((p) => SECRET.test(p)) || (inside(path, HOME) && !inside(path, this.work) && !!parts[0]?.startsWith("."));
  }

  /** File yang hasilnya udah diterima owner. */
  private approved(path: string): boolean {
    const name = path.slice(this.work.length + 1);
    return this.store.tasks().some((t) => t.decision && t.artifacts.some((a) => a.name === name));
  }

  check(q: Ask): Verdict {
    const no = (path: string, by: AccessEntry["by"], why: string): Verdict => ({ verdict: "deny", path, by, why });
    if (q.op === "write" && !q.can.includes("files")) return no(q.path, "role", "Peran ini nggak punya kemampuan nulis file.");
    let path: string;
    try {
      path = canon(q.path);
    } catch (e) {
      return no(q.path, blocked(e) ? "macos" : "policy", blocked(e) ? macosSays(q.path) : (e as Error).message);
    }
    const lexical = resolve(q.path);
    if (this.secret(path) || this.secret(lexical)) return no(path, "secret", "File ini kelihatan nyimpen kunci atau password, jadi nggak pernah dibuka.");
    if (inside(path, this.work)) {
      if (q.op === "write" && this.approved(path)) return { verdict: "ask", path, how: "file", level: "write", why: "File ini hasil yang udah lu terima." };
      return { verdict: "allow", path, rule: null };
    }
    const wrong = this.refuse(path);
    if (wrong) return no(path, "policy", wrong);
    if (q.op === "write" && this.vault(path)) return no(path, "policy", "Vault cuma boleh dibaca.");

    const r = this.ruleFor(path, q.role, q.taskId);
    if (!r) {
      if (this.linked(lexical, path)) return no(path, "policy", `Ini jalan pintas ke luar folder yang diizinin: ${short(path)}.`);
      const level = q.op === "read" ? "read" : existsSync(path) ? "write" : "create";
      return { verdict: "ask", path, how: "folder", level, why: "Folder ini belum diizinin." };
    }
    if (r.level === "none") return no(path, "policy", `Akses ke ${short(r.path)} udah dicabut owner.`);
    if (r.roles && !r.roles.includes(q.role)) return { verdict: "ask", path, how: "folder", level: q.op === "read" ? "read" : existsSync(path) ? "write" : "create", why: `Folder ${short(r.path)} baru dibuka buat peran lain.` };
    if (r.level === "ask") return { verdict: "ask", path, how: "file", level: q.op === "read" ? "read" : "write", why: `${short(r.path)} disetel minta izin tiap kali.` };
    if (q.op === "read" || r.level === "write") return { verdict: "allow", path, rule: r };
    if (r.level === "create") {
      return existsSync(path)
        ? { verdict: "ask", path, how: "file", level: "write", why: "Folder ini cuma boleh nambah file baru, dan file ini udah ada." }
        : { verdict: "allow", path, rule: r };
    }
    return no(path, "policy", `${short(r.path)} cuma boleh dibaca.`);
  }

  /** Alamatnya kelihatan di folder yang diizinin, tapi aslinya di luar. */
  private linked(lexical: string, path: string): boolean {
    return path !== lexical && [this.work, WORKSPACE, ...this.rules().map((r) => r.path)].some((root) => inside(lexical, root) && !inside(path, root));
  }

  /** Cek, catat, dan pakai izinnya. */
  use(q: Ask, note = ""): Verdict {
    const v = this.check(q);
    this.store.addAccess({ role: q.role, taskId: q.taskId, op: q.op, path: v.path, verdict: v.verdict, by: v.verdict === "deny" ? v.by : "policy", note: v.verdict === "allow" ? note : v.why });
    if (v.verdict === "allow" && v.rule) this.touch(v.rule, q.role);
    return v;
  }

  private touch(r: Trust, role: string) {
    if (r.term === "once") {
      this.store.addAccess({ role, taskId: r.taskId, op: "read", path: r.path, verdict: "revoke", by: "policy", note: "Izin sekali udah kepakai." });
      return this.save((this.store.get<Trust[]>("access") ?? []).filter((x) => x.id !== r.id));
    }
    const now = Date.now();
    if (now - (this.touched.get(r.id) ?? 0) < 2_000) return;
    this.touched.set(r.id, now);
    this.save((this.store.get<Trust[]>("access") ?? []).map((x) => (x.id === r.id ? { ...x, usedAt: now, usedBy: role } : x)));
  }

  /** Folder yang ditawarin ke owner buat satu file, dari paket produksinya sampai folder induk. */
  choices(path: string, role: string): FolderAsk["options"] {
    // Folder yang sengaja dibuka buat peran tertentu cuma bisa ditambah di folder itu sendiri, bukan lewat induknya.
    const r = this.ruleFor(real(path), role);
    if (r?.roles && !r.roles.includes(role)) return [{ path: r.path, label: short(r.path) }];
    const first = existsSync(path) && !basename(path).includes(".") ? path : dirname(path);
    const all: string[] = [];
    for (let at = first; at !== sep && !this.refuse(at); at = dirname(at)) all.push(at);
    // Paket di bawah sumber memory lebih pas daripada subfolder satu-satu.
    const root = this.hooks.sources().map((s) => real(s.path)).find((s) => inside(path, s));
    const pack = root && all.find((p) => dirname(p) === root);
    return [...new Set([pack ?? all[0], ...all].filter((p): p is string => !!p))].slice(0, 6).map((p) => ({ path: p, label: short(p) }));
  }

  // ---- perubahan dari owner ----

  add(raw: { path: string; level: AccessLevel; term: AccessTerm; deep?: boolean; roles?: string[] | null; taskId?: string | null }, old?: string): Trust {
    let path: string;
    try {
      path = canon(raw.path);
    } catch (e) {
      throw new BadAction(blocked(e) ? macosSays(raw.path) : "Foldernya nggak ketemu.");
    }
    if (!existsSync(path)) throw new BadAction("Foldernya nggak ketemu.");
    if (inside(path, this.work)) throw new BadAction("Workspace udah kebuka buat semua peran.");
    const wrong = this.refuse(path);
    if (wrong) throw new BadAction(wrong);
    this.guard(path, raw.level);
    if (raw.term === "task" && !this.store.task(raw.taskId ?? "")) throw new BadAction("Pilih task-nya dulu.");
    const made: Trust = {
      id: randomUUID().slice(0, 8), path, label: this.hooks.sources().find((s) => real(s.path) === path)?.label ?? basename(path), level: raw.level, term: raw.term,
      taskId: raw.term === "task" ? raw.taskId! : null, session: raw.term === "session" ? SESSION : null, deep: raw.deep ?? true, roles: raw.roles?.length ? raw.roles : null, at: Date.now(), usedAt: null, usedBy: null,
    };
    // Satu peran satu aturan per folder, supaya yang kelihatan di layar pasti yang berlaku. Peran lain nggak kesenggol.
    const rest = this.rules().flatMap((r) => {
      if (r.path !== path || r.id === old || (r.term === "task" && made.term === "task" && r.taskId !== made.taskId)) return r.id === old ? [] : [r];
      const left = r.roles && made.roles ? r.roles.filter((x) => !made.roles!.includes(x)) : [];
      return left.length ? [{ ...r, roles: left }] : [];
    });
    this.save([...rest, made]);
    this.store.addAccess({ role: "lu", taskId: made.taskId, op: made.level, path, verdict: made.level === "none" ? "revoke" : "grant", by: "owner", note: made.term });
    this.hooks.moved?.();
    void this.probe(path);
    return made;
  }

  change(id: string, patch: Partial<Pick<Trust, "level" | "term" | "deep" | "roles" | "taskId">>) {
    const r = this.need(id);
    this.add({ ...r, ...patch }, id);
  }

  /** Cabut tanpa ngelupain: selama masih di daftar, peran langsung ditolak dan nggak nanya lagi. */
  revoke(id: string) {
    const r = this.need(id);
    this.save(this.rules().map((x) => (x.id === id ? { ...x, level: "none", term: "always", at: Date.now() } : x)));
    this.store.addAccess({ role: "lu", taskId: null, op: "none", path: r.path, verdict: "revoke", by: "owner", note: "" });
    this.hooks.moved?.();
  }

  remove(id: string) {
    const r = this.need(id);
    this.save(this.rules().filter((x) => x.id !== id));
    this.store.addAccess({ role: "lu", taskId: null, op: "none", path: r.path, verdict: "revoke", by: "owner", note: "Dihapus dari daftar." });
    this.hooks.moved?.();
  }

  private need(id: string): Trust {
    const r = this.rules().find((x) => x.id === id);
    if (!r) throw new BadAction("Izin folder itu udah nggak ada.");
    return r;
  }

  private guard(path: string, level: AccessLevel) {
    if (["create", "write"].includes(level) && this.vault(path)) throw new BadAction("Vault cuma bisa dibaca. Nulis ke Vault belum didukung.");
  }

  // ---- buat bagian lain ----

  /** Project Memory berhenti baca folder yang aksesnya dicabut. */
  memoryOk(path: string): boolean {
    return this.ruleFor(real(path))?.level !== "none";
  }

  /** Folder yang boleh dibaca peran ini tanpa nanya. */
  readable(role: string, taskId: string | null): string[] {
    return this.rules()
      .filter((r) => r.deep && ["read", "create", "write"].includes(r.level) && r.term !== "once" && (!r.roles || r.roles.includes(role)) && (r.term !== "task" || r.taskId === taskId))
      .map((r) => r.path);
  }

  /**
   * Isi profil sandbox buat peran yang jalan lewat Codex. Semua yang nggak disebut di sini ketutup,
   * termasuk folder home. Yang dicabut ditutup lagi walau folder induknya kebuka.
   */
  sandbox(role: string, taskId: string | null, programs: string[]): Record<string, unknown> {
    const open = [this.work, `${this.data}/images`, ...this.readable(role, taskId)];
    const out: Record<string, unknown> = { ":minimal": "read" };
    for (const p of [...programs, ...open]) out[p] = "read";
    for (const r of this.rules()) if (!open.includes(r.path) && open.some((o) => inside(r.path, o))) out[r.path] = "deny";
    for (const p of open) for (const g of SECRET_GLOBS) out[`${p}/${g}`] = "deny";
    return out;
  }

  /** Bedain siapa yang nolak satu path, dari pesan error command. */
  explain(role: string, taskId: string | null, output: string): string | null {
    const path = /(\/[^\n:]+): (?:Operation not permitted|Permission denied)/.exec(output)?.[1];
    if (!path) return null;
    const v = this.check({ role, can: [], op: "read", path, taskId });
    if (v.verdict === "allow") {
      this.store.addAccess({ role, taskId, op: "read", path: v.path, verdict: "deny", by: "macos", note: macosSays(v.path) });
      return macosSays(v.path);
    }
    this.store.addAccess({ role, taskId, op: "read", path: v.path, verdict: "deny", by: "provider", note: v.why });
    return `Sandbox Codex nutup ${short(v.path)}. ${v.why} Atur di Pengaturan, Izin folder.`;
  }

  /** Nyoba baca beneran. macOS bisa nanya di sini, dan itu cuma owner yang bisa jawab. */
  async probe(path: string): Promise<Probe> {
    const done = (state: Probe["state"], note: string) => {
      const p = { state, note, at: Date.now() };
      this.probes.set(path, p);
      this.hooks.changed();
      return p;
    };
    try {
      const all = await readdir(path, { withFileTypes: true });
      const files = all.filter((e) => e.isFile() && !e.name.startsWith(".")).slice(0, 40);
      const away = await dataless(path);
      const local = files.find((f) => !away.has(`${path}/${f.name}`));
      if (local) {
        const h = await open(`${path}/${local.name}`);
        await h.read(Buffer.alloc(1), 0, 1, 0).finally(() => h.close());
      } else if (files.length) return done("cloud", "Isinya masih di iCloud. Diunduh waktu dibutuhin.");
      return done("ok", `${all.length} isi kebaca${away.size ? `, ${away.size} file masih di iCloud` : ""}.`);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (blocked(e)) return done("denied", macosSays(path));
      return code === "ENOENT" ? done("missing", "Foldernya udah pindah atau dihapus.") : done("error", (e as Error).message);
    }
  }

  view(): AccessView {
    const rules = this.rules();
    const row = (t: Trust, fixed = false): TrustRow => ({ ...t, fixed, vault: this.vault(t.path), probe: this.probes.get(t.path) ?? null });
    const sources = this.hooks.sources();
    const wanted = [
      { path: `${HOME}/Downloads`, label: "Downloads", why: "Cuma file yang relevan yang dibaca. Isinya nggak diindeks." },
      { path: `${HOME}/Desktop`, label: "Desktop", why: "Pilih kalau subfolder proyeknya aja nggak cukup. Isinya nggak diindeks." },
      ...sources.map((s) => ({ path: real(s.path), label: s.label, why: s.vault ? "Dipakai Project Memory. Selalu cuma dibaca." : "Referensi produksi." })),
    ];
    return {
      rows: [
        row({ id: "workspace", path: this.work, label: "Workspace", level: "write", term: "always", taskId: null, session: null, deep: true, roles: null, at: 0, usedAt: null, usedBy: null }, true),
        ...rules.sort((a, b) => a.label.localeCompare(b.label)).map((r) => row(r)),
      ],
      recommended: wanted.filter((w) => !rules.some((r) => r.path === w.path)).map((w) => ({ ...w, level: "read" as const })),
    };
  }
}

const blocked = (e: unknown) => ["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "");
export const macosSays = (path: string) => `macOS nolak akses ke ${short(path)}. Buka Pengaturan Sistem, Privasi & Keamanan, File dan Folder, lalu nyalain Duo Studio.`;

const known = new Map<string, string>();
/** Lokasi asli folder yang ada di config. Kalau belum ada, dipakai apa adanya. */
function real(path: string): string {
  const old = known.get(path);
  if (old) return old;
  try {
    const at = native(path);
    known.set(path, at);
    return at;
  } catch {
    return path;
  }
}

function dataless(root: string): Promise<Set<string>> {
  if (process.platform !== "darwin") return Promise.resolve(new Set());
  return new Promise((done) => execFile("/usr/bin/find", [root, "-maxdepth", "1", "-type", "f", "-flags", "+dataless", "-print0"], { maxBuffer: 8e6 }, (_e, out) => done(new Set((out ?? "").split("\0").filter(Boolean)))));
}
