import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, rm, stat, statfs, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { type CheckRow, type OpId, type Preflight, type Role, type Stage, type StagePlan, type Task } from "../shared.ts";
import { type Access, macosSays, short } from "./access.ts";
import type { Backups } from "./backup.ts";
import { DATA } from "./config.ts";
import { TOOL_NAMES } from "./plan.ts";
import type { Runner } from "./runner.ts";

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const referencePaths = (refs: string[]) =>
  refs.map((r) => /(?:^|\s|\()((?:~|\/)[^\n]*?)\)?$/.exec(r.trim())?.[1]?.replace(/^~(?=\/)/, homedir())).filter((p): p is string => !!p);

/** Nyoba kemampuan yang beneran dibutuhin tahap ini. Centang cuma muncul dari percobaan yang berhasil. */
export class Preflights {
  constructor(private access: Access, private runner: Runner, private backups: Backups) {}

  async check(t: Task, stage: Pick<Stage, "id" | "tools" | "runs" | "packages">, role: Role, connection: { ok: boolean; note: string }): Promise<Preflight> {
    const rows: CheckRow[] = [];
    const add = (id: string, label: string, state: CheckRow["state"], note = "", required = true) => void rows.push({ id, label, state, note, required });
    const attempt = async (id: string, label: string, job: () => Promise<string | void>, required = true) => {
      try {
        add(id, label, "ok", (await job()) ?? "", required);
      } catch (e) {
        add(id, label, "missing", said(e), required);
      }
    };
    add("connection", `${role.name} nyambung`, connection.ok ? "ok" : "missing", connection.note);
    const lacks = stage.tools.filter((c) => !role.can.includes(c));
    if (lacks.length) add("tools", "Alat yang dibutuhin", "missing", `${role.name} nggak punya ${lacks.map((c) => TOOL_NAMES[c]).join(", ")}.`);

    if (stage.tools.includes("files")) {
      const probe = `${this.access.work}/tasks/${t.id}/.cek-${randomUUID().slice(0, 6)}`;
      await attempt("write", "Nulis dan baca file kerja", async () => {
        await mkdir(probe.slice(0, probe.lastIndexOf("/")), { recursive: true });
        await writeFile(probe, "cek");
        const h = await open(probe);
        const got = await h.readFile("utf8").finally(() => h.close());
        await rm(probe);
        if (got !== "cek") throw new Error("Isi yang kebaca beda dari yang ditulis.");
      });
      await attempt("backup", "Backup dan SHA256", async () => {
        const at = `${DATA}/backup/.cek-${randomUUID().slice(0, 6)}`;
        await mkdir(`${DATA}/backup`, { recursive: true });
        await writeFile(at, "");
        await rm(at);
        const s = await statfs(DATA);
        const free = s.bavail * s.bsize;
        if (free < 600 * 1024 * 1024) throw new Error(`Disk tinggal ${(free / 1e9).toFixed(1)} GB.`);
        return `Sisa disk ${(free / 1e9).toFixed(1)} GB`;
      });
    }
    for (const path of [...new Set(referencePaths(t.brief?.references ?? []))].slice(0, 20)) await this.reference(path, role, t.id, add);

    const wanted = new Set<OpId>(stage.runs ?? []);
    if (stage.tools.includes("run")) for (const op of ["python", "luau", "node"] as const) {
      const r = await this.runner.opReady(op);
      add(op, { python: "Runtime Python", luau: "Runtime Luau offline", node: "Runtime Node.js" }[op], r.ok ? "ok" : "missing", r.note, wanted.has(op));
    } else if (wanted.size) add("run", "Tes lokal", "missing", `Tahap ini butuh tes ${[...wanted].join(", ")}, tapi alat "run" nggak dikasih di brief.`);
    if (stage.packages?.length && stage.tools.includes("run")) {
      const gone = await this.runner.missingPackages(stage.packages);
      add("packages", "Paket Python", gone.length ? "missing" : "ok", gone.length ? `Belum ada: ${gone.join(", ")}.` : stage.packages.join(", "));
    }
    return { at: Date.now(), role: role.id, rows };
  }

  private async reference(path: string, role: Role, taskId: string, add: (id: string, label: string, state: CheckRow["state"], note?: string, required?: boolean) => void) {
    const label = `Baca ${short(path)}`;
    const id = `ref:${path}`;
    const v = this.access.check({ role: role.id, can: [], op: "read", path, taskId });
    if (v.verdict === "deny") return add(id, label, "missing", v.why);
    if (v.verdict === "ask") return add(id, label, "ask", "Bakal minta izin folder sekali waktu tahap mulai.", false);
    if (!existsSync(v.path)) return add(id, label, "missing", "File acuannya nggak ada.");
    try {
      const info = await stat(v.path);
      if (info.isFile() && info.size > 0 && info.blocks === 0) return add(id, label, "missing", "Masih di iCloud. Unduh dulu lewat Finder.");
      if (info.isFile()) {
        const h = await open(v.path);
        await h.read(Buffer.alloc(1), 0, 1, 0).finally(() => h.close());
      }
      add(id, label, "ok");
    } catch (e) {
      add(id, label, "missing", ["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "") ? macosSays(path) : said(e));
    }
  }

  /** Kemampuan nyata tiap peran, buat ChatGPT waktu nyusun rencana. */
  async matrix(roles: Role[], offline: (r: Role) => string | null): Promise<string> {
    const [py, lu, no] = await Promise.all((["python", "luau", "node"] as const).map((op) => this.runner.opReady(op)));
    const run = [`Python ${py!.ok ? `siap, ${py!.note}` : `nggak ada (${py!.note})`}`, `Luau offline ${lu!.ok ? `siap, ${lu!.note}` : `nggak ada (${lu!.note})`}`, `Node.js ${no!.ok ? `siap, ${no!.note}` : `nggak ada (${no!.note})`}`].join("; ");
    return `${roles.map((r) => {
      const off = offline(r);
      return `- ${r.id}: ${off ? `nggak bisa dipakai, ${off}` : r.can.length ? r.can.map((c) => (c === "run" ? `run (${run})` : c)).join(", ") : "cuma ngobrol"}`;
    }).join("\n")}\n- app: backup asli dengan SHA256, cek JSON, CSV, dan ZIP, grafik, lembar perbandingan, dan laporan tes. Kebuka buat peran yang punya "files".`;
  }
}

/** Yang bikin tahap nggak bisa mulai. */
export const lacking = (p: Preflight): CheckRow[] => p.rows.filter((r) => r.required && r.state === "missing");

/** Tahap ini bisa dikerjain siapa lagi, dari alat yang diminta. */
export const alternatives = (stage: StagePlan, roles: Role[], ready: (r: Role) => boolean) =>
  roles.filter((r) => r.id !== stage.role && r.via && ready(r) && stage.tools.length > 0 && stage.tools.every((c) => r.can.includes(c))).map((r) => r.id);
