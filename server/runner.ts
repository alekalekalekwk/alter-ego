import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, resolve } from "node:path";
import type { CodeOp, OpId, OpInfo, OpPolicy, Role, RunAsk, RunGrant, RunRecord, Stage, Task } from "../shared.ts";
import { type Access, canon, inside, short } from "./access.ts";
import type { Backups } from "./backup.ts";
import { BadAction } from "./errors.ts";
import { redact } from "./facts.ts";
import { listFiles, sha256, sizeText } from "./files.ts";
import type { Answer } from "./ledger.ts";
import { type Fence, run, testIsolation } from "./sandbox.ts";
import type { Store } from "./store.ts";
import { parseCsv } from "./verify.ts";
import { chartSvg, contactSvg, toPng } from "./visuals.ts";

const CODE: Record<CodeOp, { ext: RegExp; where: string[]; version: string[] }> = {
  python: { ext: /\.py$/, version: ["-V"], where: ["/Library/Frameworks/Python.framework/Versions/Current/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/Library/Developer/CommandLineTools/usr/bin/python3"] },
  luau: { ext: /\.luau?$/, version: ["--version"], where: ["/opt/homebrew/bin/luau", "/usr/local/bin/luau", `${homedir()}/.rokit/bin/luau`, "/opt/homebrew/bin/lune", "/usr/local/bin/lune", `${homedir()}/.rokit/bin/lune`] },
  node: { ext: /\.[cm]?js$/, version: ["-v"], where: ["/usr/local/bin/node", "/opt/homebrew/bin/node"] },
};
const isCode = (op: OpId): op is CodeOp => op in CODE;

const OPS: { id: OpId; label: string; about: string; policy: OpPolicy }[] = [
  { id: "inspect", label: "File inspection", about: "Cek ukuran, isi ZIP, serta format JSON dan CSV.", policy: "project" },
  { id: "checksum", label: "Checksum verification", about: "Hitung dan bandingin SHA256.", policy: "project" },
  { id: "backup", label: "Backup creation", about: "Salin file produksi dan cek ulang salinannya.", policy: "project" },
  { id: "python", label: "Python test runner", about: "Jalanin tes Python proyek di dalam sandbox.", policy: "task" },
  { id: "luau", label: "Luau test runner", about: "Jalanin tes Luau offline. Ini bukan bukti dari Studio atau Play.", policy: "task" },
  { id: "node", label: "Node test runner", about: "Jalanin tes Node.js proyek di dalam sandbox.", policy: "task" },
  { id: "media", label: "Media processing", about: "Bikin grafik dari CSV dan lembar perbandingan gambar.", policy: "project" },
  { id: "report", label: "Report generation", about: "Susun laporan dari hasil eksekusi yang dicatat app.", policy: "project" },
];
const MAX_TIMEOUT = 900;
const SOURCE = /\.(py|luau?|[cm]?js|ts|sh)$/;

export interface OpInput {
  op: OpId;
  script?: string;
  args?: string[];
  /** Folder atau file yang boleh dibaca script. */
  inputs?: string[];
  /** Folder hasil, relatif dari workspace. Kosong berarti folder baru khusus eksekusi ini. */
  output?: string;
  timeout?: number;
  paths?: string[];
  expect?: Record<string, string>;
  label?: string;
  chart?: { file: string; x: string; y: string[] };
  images?: { path: string; label: string }[];
}

export interface Who {
  task: Task;
  stage: Pick<Stage, "id" | "attempt">;
  role: Role;
  signal: AbortSignal;
  /** Minta izin folder lewat broker yang sama kayak tool file. */
  open: (path: string, op: "read" | "write") => Promise<Answer>;
  ask: (ask: RunAsk) => Promise<Answer & { term?: RunAsk["terms"][number] }>;
  log: (r: RunRecord) => void;
  /** Hasil yang perlu disimpan sebagai bukti tahap. */
  keep: (path: string, source: string) => void;
}

class Tech extends Error {
  constructor(public why: string, message: string) {
    super(message);
  }
}

const PY_CHECK = `
import ast, importlib.util, json, os, sys
entry, *extra = sys.argv[1:]
missing, seen, todo = set(), set(), [entry] if entry != "-" else []
if todo: sys.path.insert(0, os.path.dirname(entry))
syntax = None
def look(name):
    try: return importlib.util.find_spec(name)
    except Exception: return None
while todo:
    p = todo.pop()
    if p in seen: continue
    seen.add(p)
    try: tree = ast.parse(open(p, encoding="utf-8").read(), p)
    except SyntaxError as e:
        syntax = f"{os.path.basename(p)} baris {e.lineno}: {e.msg}"; break
    for n in ast.walk(tree):
        names = [a.name for a in n.names] if isinstance(n, ast.Import) else [n.module] if isinstance(n, ast.ImportFrom) and n.module and not n.level else []
        for name in names:
            top = name.split(".")[0]
            local = os.path.join(os.path.dirname(entry), top + ".py")
            if os.path.exists(local): todo.append(local)
            elif not look(top): missing.add(top)
missing.update(n for n in extra if not look(n))
print(json.dumps({"missing": sorted(missing), "syntax": syntax}))
`;

/**
 * Yang ngejalanin kerjaan lokal. Worker cuma milih operasi dan parameternya, bukan ngetik command.
 * Script proyek jalan di sandbox macOS tanpa jaringan, dan izinnya berlaku buat satu versi script.
 */
export class Runner {
  private found = new Map<CodeOp, OpInfo["runtime"]>();
  private isolation: { ok: boolean; note: string } | null = null;
  private busy: string | null = null;
  private told = 0;

  constructor(private store: Store, private access: Access, private backups: Backups, private changed: () => void = () => {}, private where: Partial<Record<CodeOp, string[]>> = {}) {}

  /** Eksekusi yang belum selesai waktu app mati nggak pernah diulang sendiri. */
  recover() {
    for (const r of this.store.runs(undefined, 200)) if (r.status === "running") this.store.saveRun({ ...r, status: "stopped", cause: "closed", reason: "App ditutup waktu ini jalan.", endedAt: Date.now() });
  }

  /** Cari runtime dan buktiin sandbox-nya. Nggak ada yang dipasang. */
  async probe() {
    this.isolation = await testIsolation();
    for (const op of Object.keys(CODE) as CodeOp[]) this.found.set(op, this.isolation.ok ? await this.runtime(op) : null);
    this.changed();
  }

  private async ready() {
    if (!this.isolation) await this.probe();
  }

  private async runtime(op: CodeOp): Promise<OpInfo["runtime"]> {
    for (const p of this.where[op] ?? CODE[op].where) {
      if (!existsSync(p)) continue;
      const path = realpathSync(p);
      const r = await run(path, CODE[op].version, { fence: this.fence(op, path, [], [], []), cwd: "/", timeout: 10_000 });
      if (r.exit === 0) return { path, version: (r.stdout || r.stderr).trim().split("\n")[0]!.slice(0, 60), hash: await sha256(path) };
    }
    return null;
  }

  private fence(op: CodeOp, path: string, read: string[], write: string[], denyWrite: string[]): Fence {
    // Python perlu pustakanya, dan versi framework-nya manggil program lain di folder yang sama.
    const python = /^\/Library\/Frameworks\/Python\.framework|^\/opt\/homebrew|^\/Library\/Developer\/CommandLineTools/.exec(path)?.[0];
    return { exec: [op === "python" && python ? python : path], read: [...(path.startsWith("/opt/homebrew") ? ["/opt/homebrew"] : []), ...read], write, denyWrite };
  }

  // ---- kebijakan ----

  private policy(op: OpId): OpPolicy {
    return this.store.get<Record<string, OpPolicy>>("run:policy")?.[op] ?? OPS.find((o) => o.id === op)!.policy;
  }

  setPolicy(op: OpId, policy: OpPolicy) {
    this.store.set("run:policy", { ...this.store.get<Record<string, OpPolicy>>("run:policy"), [op]: policy });
    // Nurunin kebijakan langsung ngehapus izin yang lebih longgar.
    const keep = (g: RunGrant) => g.op !== op || policy === "project" || (policy === "task" && g.taskId !== null);
    this.store.set("run:grants", this.grants().filter(keep));
    this.store.addAccess({ role: "lu", taskId: null, op: `run:${op}`, path: op, verdict: policy === "off" ? "revoke" : "grant", by: "owner", note: policy });
    this.changed();
  }

  grants(): RunGrant[] {
    return (this.store.get<RunGrant[]>("run:grants") ?? []).filter((g) => !g.taskId || !["done", "cancelled", undefined].includes(this.store.task(g.taskId)?.state));
  }

  revoke(id: string) {
    this.store.set("run:grants", this.grants().filter((g) => g.id !== id));
    this.changed();
  }

  ops(roles: Role[]): OpInfo[] {
    return OPS.map((o) => {
      const code = isCode(o.id);
      const runtime = code ? (this.found.get(o.id as CodeOp) ?? null) : null;
      const policy = this.policy(o.id);
      const note = policy === "off" ? "Dimatiin owner." : !code ? "" : !this.isolation ? "Belum dicek." : !this.isolation.ok ? this.isolation.note : runtime ? "" : `${o.label.split(" ")[0]} nggak ketemu di Mac ini.`;
      return { ...o, code, policy, runtime, ready: !note, note, roles: roles.filter((r) => r.via && r.can.includes(code ? "run" : "files")).map((r) => r.id) };
    });
  }

  view(roles: Role[]) {
    return { ops: this.ops(roles), grants: this.grants(), isolation: this.isolation };
  }

  async opReady(op: OpId): Promise<{ ok: boolean; note: string }> {
    await this.ready();
    const o = this.ops([]).find((x) => x.id === op)!;
    return { ok: o.ready, note: o.ready ? (o.runtime?.version ?? "Siap") : o.note };
  }

  /** Paket Python yang nggak ada. Dicek beneran di dalam sandbox. */
  async missingPackages(names: string[]): Promise<string[]> {
    await this.ready();
    const rt = this.found.get("python");
    if (!names.length) return [];
    if (!rt) return names;
    const r = await run(rt.path, ["-c", PY_CHECK, "-", ...names], { fence: this.fence("python", rt.path, [], [], []), cwd: "/", timeout: 20_000 });
    return r.exit === 0 ? JSON.parse(r.stdout).missing : names;
  }

  // ---- eksekusi ----

  async operate(input: OpInput, who: Who): Promise<RunRecord> {
    await this.ready();
    const { task, stage, role } = who;
    const spec = OPS.find((o) => o.id === input.op)!;
    if (this.busy) throw new BadAction("Masih ada eksekusi lokal lain yang jalan. Tunggu selesai dulu.");
    let r: RunRecord = {
      id: randomUUID().slice(0, 8), op: input.op, role: role.id, taskId: task.id, threadId: task.threadId, stage: stage.id, attempt: stage.attempt, title: spec.label, script: null, args: input.args ?? [],
      status: "running", cause: null, reason: null, startedAt: Date.now(), endedAt: null, exit: null, runtime: null, scriptHash: null, inputHash: null, progress: null, outputs: [],
    };
    this.busy = r.id;
    const end = (patch: Partial<RunRecord>) => {
      r = this.store.saveRun({ ...r, endedAt: Date.now(), ...patch });
      who.log(r);
      this.changed();
      return r;
    };
    try {
      const need = isCode(input.op) ? "run" : "files";
      if (!role.can.includes(need)) throw new Tech("role", `${role.name} nggak punya kemampuan ini di tahap sekarang.`);
      const state = this.ops([]).find((o) => o.id === input.op)!;
      if (!state.ready) throw new Tech(state.policy === "off" ? "policy" : "unavailable", state.note);
      if (isCode(input.op)) return await this.code(input.op, input, who, (patch) => (r = this.store.saveRun({ ...r, ...patch }), who.log(r), this.changed(), r), end);
      return end({ status: "passed", exit: 0, ...(await this.builtin(input, who, r)) });
    } catch (e) {
      if (who.signal.aborted) return end({ status: "stopped", cause: "stopped", reason: "Dihentiin owner." });
      if (e instanceof Tech) return end({ status: "technical", cause: e.why, reason: e.message });
      if (e instanceof BadAction) return end({ status: "failed", cause: "input", reason: e.message });
      const code = (e as NodeJS.ErrnoException).code;
      const why = code === "EPERM" || code === "EACCES" ? "macos" : "internal";
      return end({ status: "technical", cause: why, reason: e instanceof Error ? e.message : String(e) });
    } finally {
      this.busy = null;
    }
  }

  private async allowed(who: Who, raw: string, op: "read" | "write" = "read"): Promise<string> {
    const path = resolve(this.access.work, raw.replace(/^~(?=\/)/, homedir()));
    const a = await who.open(path, op);
    if (!a.ok) throw new Tech("permission", a.note ?? `${short(path)} nggak boleh dibuka.`);
    const at = canon(path);
    if (op === "read" && !existsSync(at)) throw new BadAction(`${short(at)} nggak ada.`);
    return at;
  }

  private async code(op: CodeOp, input: OpInput, who: Who, save: (p: Partial<RunRecord>) => RunRecord, end: (p: Partial<RunRecord>) => RunRecord): Promise<RunRecord> {
    const { task, stage, role } = who;
    const rt = this.found.get(op)!;
    if (!input.script) throw new BadAction("Script-nya belum disebut.");
    const script = await this.allowed(who, input.script);
    if (!CODE[op].ext.test(script)) throw new BadAction(`${basename(script)} bukan file ${op}.`);
    if (!inside(script, this.access.work)) throw new BadAction("Script cuma bisa dijalanin dari workspace. Salin dulu ke sana.");
    const args = (input.args ?? []).map(String);
    if (args.length > 30 || args.some((a) => a.length > 1_000 || a.includes("\0"))) throw new BadAction("Parameternya kepanjangan.");
    const reads: string[] = [];
    for (const p of input.inputs ?? []) reads.push(await this.allowed(who, p));
    const timeout = Math.min(Math.max(Math.round(input.timeout ?? 120), 5), MAX_TIMEOUT);

    const own = input.output ? null : `${this.access.work}/tasks/${task.id}/runs/${randomUUID().slice(0, 8)}`;
    const output = own ?? resolve(this.access.work, input.output!);
    if (!inside(output, this.access.work) || output === this.access.work) throw new BadAction("Folder hasil harus subfolder di workspace.");
    if (!own) await this.allowed(who, `${output}/.hasil`, "write");
    const folder = dirname(script);
    if (inside(folder, output)) throw new BadAction("Folder hasil nggak boleh berisi script-nya sendiri. Pakai subfolder lain.");

    let bundle = await this.bundle(script, reads);
    const relScript = script.slice(this.access.work.length + 1);
    const relOut = own ? "folder baru tiap eksekusi" : output.slice(this.access.work.length + 1);
    const key = (b: string) => createHash("sha256").update(JSON.stringify([op, rt.hash, role.id, script, b, args, [...reads].sort(), relOut, timeout])).digest("hex");
    const grants = this.grants();
    const policy = this.policy(op);
    const old = grants.find((g) => g.key === key(bundle) && (g.taskId === null || g.taskId === task.id));
    if (old && policy !== "ask") this.store.set("run:grants", grants.map((g) => (g.id === old.id ? { ...g, usedAt: Date.now() } : g)));
    else {
      const terms: RunAsk["terms"] = policy === "project" ? ["once", "task", "project"] : policy === "task" ? ["once", "task"] : ["once"];
      const before = this.store.runs(task.id, 200).some((x) => x.op === op && x.script === relScript && x.status !== "technical") || grants.some((g) => g.op === op && g.script === relScript);
      const a = await who.ask({ op, script: relScript, args, runtime: `${rt.version} (${rt.path})`, reads: [folder, ...reads].map(short), writes: relOut, timeout, changed: before, terms });
      if (!a.ok) throw new Tech("denied", a.note ?? "Owner nolak eksekusi ini.");
      // Isinya dihitung lagi: yang jalan harus persis yang dilihat owner.
      const now = await this.bundle(script, reads);
      if (now !== bundle) throw new Tech("changed", "Script-nya berubah waktu nunggu izin. Minta izin lagi buat versi barunya.");
      bundle = now;
      if (a.term && a.term !== "once" && terms.includes(a.term)) {
        const g: RunGrant = { id: randomUUID().slice(0, 8), key: key(bundle), op, role: role.id, script: relScript, args, bundle, taskId: a.term === "task" ? task.id : null, at: Date.now(), usedAt: Date.now() };
        this.store.set("run:grants", [...this.grants().filter((x) => x.key !== g.key), g]);
        this.store.addAccess({ role: role.id, taskId: task.id, op: `run:${op}`, path: script, verdict: "grant", by: "owner", note: a.term });
      }
    }

    const inputHash = await this.digest(reads.filter((p) => p !== folder));
    save({ title: basename(script), script: relScript, runtime: `${rt.version}`, scriptHash: await sha256(script), inputHash, startedAt: Date.now() });
    const read = [folder, ...reads];
    if (op === "python") {
      const c = await run(rt.path, ["-c", PY_CHECK, script], { fence: this.fence(op, rt.path, read, [], []), cwd: folder, timeout: 20_000, signal: who.signal });
      const { missing, syntax } = c.exit === 0 ? (JSON.parse(c.stdout) as { missing: string[]; syntax: string | null }) : { missing: [], syntax: c.stderr.trim().split("\n").at(-1) ?? "Gagal dicek" };
      if (missing.length) return end({ status: "technical", cause: "dependency", reason: `Paket Python belum ada: ${missing.join(", ")}.` });
      if (syntax) return end({ status: "failed", cause: "syntax", reason: `Syntax error di ${syntax}` });
    }
    if (op === "node") {
      const c = await run(rt.path, ["--check", script], { fence: this.fence(op, rt.path, read, [], []), cwd: folder, timeout: 20_000, signal: who.signal });
      if (c.exit !== 0) return end({ status: "failed", cause: "syntax", exit: c.exit, reason: "Syntax error.", stderr: redact(c.stderr).slice(-8_000) });
    }

    await mkdir(output, { recursive: true });
    const was = new Map((await listFiles(output)).map((f) => [f.path, f]));
    // Folder hasil yang udah ada isinya bisa ketimpa script, jadi disalin dulu.
    if (was.size) {
      try {
        await this.backups.create(task, stage.id, [output], `Sebelum ${basename(script)}`, { auto: true, big: true });
      } catch (e) {
        throw new Tech("backup", `Backup sebelum eksekusi gagal, jadi nggak dijalanin. ${(e as Error).message}`);
      }
    }
    const safe = this.access.acceptedIn(output);
    const list = op === "node" && /\.test\.[cm]?js$/.test(script) ? ["--test", "--test-isolation=none", script, ...args] : [script, ...(op === "luau" && args.length ? ["-a"] : []), ...args];
    let progress: RunRecord["progress"] = null;
    const got = await run(rt.path, rt.path.endsWith("/lune") ? ["run", ...list] : list, {
      fence: this.fence(op, rt.path, read, [output], [folder, ...safe]), cwd: output, timeout: timeout * 1_000, signal: who.signal,
      env: { DUO_OUT: output, DUO_PROJECT: this.access.work, PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", MPLBACKEND: "Agg", MPLCONFIGDIR: output },
      line: (l) => {
        const m = /\bprogress\b\D{0,3}(\d+)\s*\/\s*(\d+)/i.exec(l);
        if (!m || Number(m[2]) < 1 || Number(m[1]) > Number(m[2])) return;
        progress = { done: Number(m[1]), total: Number(m[2]) };
        if (Date.now() - this.told < 400) return;
        this.told = Date.now();
        save({ progress });
      },
    });
    const outputs: RunRecord["outputs"] = [];
    for (const f of await listFiles(output, 2_000)) {
      const o = was.get(f.path);
      if (/\/(fontlist-[^/]+\.json|\.matplotlib)/.test(f.path) || (o && o.mtime === f.mtime && o.size === f.size)) continue;
      outputs.push({ name: f.path.slice(this.access.work.length + 1), size: f.size, hash: await sha256(f.path) });
      if (outputs.length >= 200) break;
    }
    for (const o of outputs.slice(0, 40)) who.keep(`${this.access.work}/${o.name}`, `Local Runner, ${rt.version}`);
    const tail = got.stderr.trim().split("\n").at(-1) ?? "";
    const base = { exit: got.exit, progress, outputs, stdout: redact(got.stdout).slice(-24_000), stderr: redact(got.stderr).slice(-24_000) };
    if (got.killed === "stopped") return end({ ...base, status: "stopped", cause: "stopped", reason: "Dihentiin owner." });
    if (got.killed) return end({ ...base, status: "technical", cause: got.killed, reason: { timeout: `Lewat batas waktu ${timeout} detik.`, memory: "Lewat batas memori 2 GB.", disk: "Disk tinggal kurang dari 500 MB." }[got.killed] });
    if (got.error) return end({ ...base, status: "technical", cause: "spawn", reason: got.error });
    if (got.exit === 0) return end({ ...base, status: "passed" });
    const gone = /(?:ModuleNotFoundError: No module named|Cannot find (?:package|module)) '([^'./][^']*)'/.exec(got.stderr)?.[1];
    if (gone) return end({ ...base, status: "technical", cause: "dependency", reason: `Paket belum ada: ${gone}.` });
    if (/Operation not permitted|EPERM/.test(tail)) return end({ ...base, status: "technical", cause: "permission", reason: `Sandbox nolak akses. ${redact(tail).slice(0, 300)}` });
    return end({ ...base, status: "failed", cause: "exit", reason: `Selesai dengan exit ${got.exit}. ${redact(tail).slice(0, 300)}`.trim() });
  }

  /** Sidik jari script dan semua kode yang bisa dia panggil. */
  private async bundle(script: string, reads: string[]): Promise<string> {
    const h = createHash("sha256");
    const seen = new Set<string>();
    for (const root of [dirname(script), ...reads]) {
      for (const f of await listFiles(root, 5_000)) {
        if ((!SOURCE.test(f.path) && f.path !== script) || seen.has(f.path)) continue;
        seen.add(f.path);
        h.update(`${f.path}\0${await sha256(f.path)}\n`);
      }
    }
    return h.digest("hex");
  }

  private async digest(all: string[]): Promise<string | null> {
    if (!all.length) return null;
    const h = createHash("sha256");
    for (const p of all) for (const f of await listFiles(p)) h.update(`${f.path}\0${await sha256(f.path)}\n`);
    return h.digest("hex");
  }

  /** Operasi yang kodenya punya app sendiri, jadi nggak ada script proyek yang jalan. */
  private async builtin(input: OpInput, who: Who, r: RunRecord): Promise<Partial<RunRecord>> {
    const { task, stage } = who;
    const paths: string[] = [];
    for (const p of input.paths ?? []) paths.push(await this.allowed(who, p));
    const name = (p: string) => (inside(p, this.access.work) ? p.slice(this.access.work.length + 1) : short(p));
    const dir = `${this.access.work}/tasks/${task.id}/runs/${r.id}`;
    const made = async (file: string) => {
      const path = `${dir}/${file}`;
      who.keep(path, "Local Runner");
      const [f] = await listFiles(path);
      return { name: name(path), size: f!.size, hash: await sha256(path) };
    };
    if (["inspect", "checksum", "backup"].includes(input.op) && !paths.length) throw new BadAction("Sebutin file atau foldernya.");

    if (input.op === "backup") {
      const b = await this.backups.create(task, stage.id, paths, input.label ?? `Backup ${task.title}`);
      return { title: "Backup", outputs: b.files.slice(0, 200).map((f) => ({ name: name(f.path), size: f.size, hash: f.hash })), stdout: `Backup ${b.id}: ${b.files.length} file, ${sizeText(b.size)}, semua checksum cocok. Disimpan app di luar workspace.` };
    }
    if (input.op === "checksum") {
      const lines: string[] = [];
      const outputs: RunRecord["outputs"] = [];
      const wrong: string[] = [];
      const left = new Map(Object.entries(input.expect ?? {}));
      for (const p of paths) for (const f of await listFiles(p)) {
        const hash = await sha256(f.path);
        const n = name(f.path);
        const want = left.get(n) ?? left.get(f.path);
        left.delete(n), left.delete(f.path);
        if (want && want.toLowerCase() !== hash) wrong.push(n);
        lines.push(`${hash}  ${n}${want ? (want.toLowerCase() === hash ? "  cocok" : "  BEDA") : ""}`);
        outputs.push({ name: n, size: f.size, hash });
      }
      const bad = [...wrong.map((n) => `${n} beda`), ...[...left.keys()].map((n) => `${n} nggak ketemu`)];
      return { title: "SHA256", outputs: outputs.slice(0, 200), stdout: lines.join("\n").slice(0, 24_000), ...(bad.length && { status: "failed" as const, exit: 1, cause: "mismatch", reason: `${bad.slice(0, 5).join(", ")}.` }) };
    }
    if (input.op === "inspect") {
      const lines: string[] = [];
      const bad: string[] = [];
      for (const p of paths) for (const f of await listFiles(p, 500)) {
        const { ok, note } = await this.look(f.path, f.size, who.signal);
        lines.push(`${name(f.path)}: ${note}`);
        if (!ok) bad.push(name(f.path));
      }
      return { title: "Cek file", stdout: lines.join("\n").slice(0, 24_000), ...(bad.length && { status: "failed" as const, exit: 1, cause: "invalid", reason: `${bad.length} file bermasalah: ${bad.slice(0, 5).join(", ")}.` }) };
    }
    await mkdir(dir, { recursive: true });
    if (input.op === "media") {
      const images: { path: string; label: string }[] = [];
      for (const i of input.images ?? []) images.push({ path: await this.allowed(who, i.path), label: i.label });
      if (!input.chart && !images.length) throw new BadAction("Isi chart atau images.");
      const file = input.chart ? "grafik" : "lembar";
      const svg = input.chart ? chartSvg(await readFile(await this.allowed(who, input.chart.file), "utf8"), input.chart, input.label ?? "") : await contactSvg(images, input.label ?? "", dir);
      await writeFile(`${dir}/${file}.svg`, svg);
      await toPng(`${dir}/${file}.svg`, `${dir}/${file}.png`);
      return { title: input.chart ? "Grafik" : "Lembar perbandingan", outputs: [await made(`${file}.png`)] };
    }
    const mine = this.store.runs(task.id, 100).filter((x) => x.stage === stage.id && x.attempt === stage.attempt && x.id !== r.id).reverse();
    const words = { running: "jalan", passed: "lolos", failed: "gagal", technical: "kendala alat", stopped: "dihentiin" };
    const text = `# ${input.label ?? `Laporan tes ${task.title}`}\n\nDisusun app dari catatan eksekusi, tahap ${stage.id} percobaan ${stage.attempt}.\n\n| Eksekusi | Runtime | Hasil | Exit | Progress | Hash script |\n|---|---|---|---|---|---|\n${mine.map((x) => `| ${x.title} | ${x.runtime ?? "app"} | ${words[x.status]}${x.reason ? `: ${x.reason.replace(/\|/g, "/")}` : ""} | ${x.exit ?? "-"} | ${x.progress ? `${x.progress.done}/${x.progress.total}` : "-"} | ${x.scriptHash?.slice(0, 12) ?? "-"} |`).join("\n")}\n`;
    await writeFile(`${dir}/laporan.md`, text);
    return { title: "Laporan tes", outputs: [await made("laporan.md")], stdout: text };
  }

  private async look(path: string, size: number, signal: AbortSignal): Promise<{ ok: boolean; note: string }> {
    const ext = extname(path).toLowerCase();
    if (ext === ".zip") {
      const zip = "/usr/bin/unzip";
      const go = (flag: string) => run(zip, [flag, path], { fence: { exec: [zip], read: [path], write: [], denyWrite: [] }, cwd: dirname(path), timeout: 60_000, signal });
      const [test, list] = await Promise.all([go("-tqq"), go("-Z1")]);
      const items = list.stdout.trim().split("\n").filter(Boolean);
      const escapes = items.filter((i) => i.startsWith("/") || i.split("/").includes(".."));
      if (test.exit !== 0) return { ok: false, note: `ZIP rusak. ${(test.stderr || test.stdout).trim().slice(0, 200)}` };
      return escapes.length ? { ok: false, note: `ZIP punya isi yang keluar dari foldernya: ${escapes[0]}` } : { ok: true, note: `ZIP utuh, ${items.length} isi, ${sizeText(size)}` };
    }
    if (size > 50e6 || ![".json", ".csv"].includes(ext)) return { ok: true, note: sizeText(size) };
    const raw = await readFile(path, "utf8");
    if (ext === ".json") {
      try {
        const v = JSON.parse(raw);
        return { ok: true, note: `JSON valid, ${Array.isArray(v) ? `${v.length} isi` : `kunci: ${Object.keys(v ?? {}).slice(0, 12).join(", ")}`}` };
      } catch (e) {
        return { ok: false, note: `JSON rusak: ${(e as Error).message.slice(0, 160)}` };
      }
    }
    const [head, ...rows] = parseCsv(raw);
    const odd = rows.filter((x) => x.length !== head?.length).length;
    return head ? { ok: !odd, note: `CSV ${rows.length} baris, kolom ${head.join(", ").slice(0, 300)}${odd ? `, ${odd} baris jumlah kolomnya salah` : ""}` } : { ok: false, note: "CSV kosong" };
  }
}
