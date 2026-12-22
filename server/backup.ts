import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { Backup, Task } from "../shared.ts";
import { type Access, canon, inside, short } from "./access.ts";
import { DATA } from "./config.ts";
import { BadAction } from "./errors.ts";
import { type FileInfo, listFiles, sha256, sizeText } from "./files.ts";
import type { Store } from "./store.ts";

const MB = 1024 * 1024;
/** Di atas ini owner yang harus mulai sendiri dari layar, sesudah lihat perkiraan ukurannya. */
export const BIG = 1024 * MB;
const SPARE = 500 * MB;

type Where = Pick<Task, "id" | "briefVersion">;

/**
 * Backup asli, disimpan di luar workspace supaya worker nggak bisa ngubah atau ngehapus. Isi yang sama
 * cuma disimpan sekali, dan tiap salinan dihitung ulang sha256-nya sebelum dianggap berhasil.
 */
export class Backups {
  constructor(private store: Store, private access: Access, private changed: () => void = () => {}, private dir = `${DATA}/backup`) {}

  private object = (hash: string) => `${this.dir}/isi/${hash.slice(0, 2)}/${hash}`;

  private async collect(paths: string[]): Promise<FileInfo[]> {
    const all = new Map<string, FileInfo>();
    for (const p of paths) {
      const at = canon(p);
      if (!existsSync(at)) throw new BadAction(`${short(at)} nggak ada, jadi nggak bisa dibackup.`);
      for (const f of await listFiles(at)) if (!this.access.isSecret(f.path)) all.set(f.path, f);
    }
    return [...all.values()];
  }

  /** Perkiraan sebelum nyalin apa pun. */
  async estimate(paths: string[]) {
    const files = await this.collect(paths);
    const size = files.reduce((a, f) => a + f.size, 0);
    await mkdir(this.dir, { recursive: true });
    const fs = await statfs(this.dir);
    return { files, size, free: fs.bavail * fs.bsize };
  }

  async create(t: Where, stage: string, paths: string[], label: string, { auto = false, big = false } = {}): Promise<Backup> {
    const { files, size, free } = await this.estimate(paths);
    if (!files.length) throw new BadAction("Nggak ada file yang bisa dibackup di situ.");
    // Folder yang isinya cuma catatan bukan backup.
    if (!auto && files.every((f) => /^readme(\.\w+)?$/i.test(basename(f.path)))) throw new BadAction("Isinya cuma README, jadi itu belum backup. Pilih file produksinya.");
    if (size > BIG && !big) throw new BadAction(`Ukurannya ${sizeText(size)}. Backup sebesar itu harus dimulai owner dari layar task.`);
    if (free - size < SPARE) throw new BadAction(`Disk nggak cukup. Butuh ${sizeText(size)}, sisa ${sizeText(free)}.`);
    const b: Backup = { id: randomUUID().slice(0, 8), taskId: t.id, stage, briefVersion: t.briefVersion, label: label.slice(0, 120), auto, at: Date.now(), files: [], size, verifiedAt: null, error: null };
    for (const f of files) b.files.push(await this.keep(f));
    await this.save(b);
    return this.verify(b.id);
  }

  private async keep(f: FileInfo) {
    const hash = await sha256(f.path);
    const to = this.object(hash);
    if (!existsSync(to)) {
      await mkdir(dirname(to), { recursive: true });
      const tmp = `${to}.${randomUUID().slice(0, 6)}`;
      await copyFile(f.path, tmp, constants.COPYFILE_FICLONE);
      if ((await sha256(tmp)) !== hash) {
        await rm(tmp);
        throw new Error(`${short(f.path)} berubah waktu lagi disalin. Coba lagi.`);
      }
      await rename(tmp, to);
      await chmod(to, 0o444);
    }
    return { path: f.path, size: f.size, hash };
  }

  private async save(b: Backup) {
    await mkdir(`${this.dir}/daftar`, { recursive: true });
    await writeFile(`${this.dir}/daftar/${b.id}.json`, JSON.stringify(b, null, 2));
    this.store.saveBackup(b);
    this.changed();
  }

  /** Baca ulang semua salinan dan cocokin ukuran serta checksum-nya. */
  async verify(id: string): Promise<Backup> {
    const b = this.need(id);
    let error: string | null = null;
    for (const f of b.files) {
      const at = this.object(f.hash);
      if (!existsSync(at)) error = `Salinan ${short(f.path)} hilang.`;
      else if ((await stat(at)).size !== f.size || (await sha256(at)) !== f.hash) error = `Salinan ${short(f.path)} rusak.`;
      if (error) break;
    }
    const next = { ...b, error, verifiedAt: error ? null : Date.now() };
    await this.save(next);
    if (error) throw new BadAction(error);
    return next;
  }

  /** Simpan satu file tepat sebelum worker ngubahnya. Satu daftar per percobaan. */
  async before(t: Where, stage: string, attempt: number, path: string) {
    if (!existsSync(path)) return;
    const label = `Sebelum perubahan, percobaan ${attempt}`;
    const old = this.store.backups(t.id).find((b) => b.auto && b.stage === stage && b.label === label && b.briefVersion === t.briefVersion);
    if (!old) return void (await this.create(t, stage, [path], label, { auto: true, big: true }));
    if (old.files.some((f) => f.path === path)) return;
    const info = await stat(path);
    const fs = await statfs(this.dir);
    if (fs.bavail * fs.bsize - info.size < SPARE) throw new BadAction("Disk nggak cukup buat backup sebelum perubahan.");
    const kept = await this.keep({ path, size: info.size, mtime: info.mtimeMs });
    await this.save({ ...old, files: [...old.files, kept], size: old.size + kept.size, verifiedAt: Date.now() });
  }

  async preview(id: string) {
    const b = this.need(id);
    const out = [];
    for (const f of b.files) {
      const there = existsSync(f.path);
      const now = there ? await sha256(f.path) : null;
      out.push({ ...f, label: short(f.path), state: !there ? ("missing" as const) : now === f.hash ? ("same" as const) : ("changed" as const), nowSize: there ? (await stat(f.path)).size : 0 });
    }
    return { backup: { ...b, files: [] }, files: out };
  }

  /** Cuma dipanggil dari tombol owner. "copy" naruh di folder baru, "place" balikin ke tempat asal. */
  async restore(id: string, how: "copy" | "place"): Promise<{ files: number; at: string }> {
    const b = await this.verify(id);
    const base = `${this.access.work}/tasks/${b.taskId}/pulih-${b.id}`;
    const { files } = await this.preview(id);
    const todo = how === "copy" ? files : files.filter((f) => f.state !== "same");
    const target = (path: string) => (how === "place" ? path : `${base}/${inside(path, this.access.work) ? path.slice(this.access.work.length + 1) : basename(path)}`);
    if (how === "copy" && existsSync(base)) throw new BadAction(`Udah pernah dipulihin ke ${short(base)}.`);
    for (const f of todo) {
      const v = this.access.check({ role: "lu", can: ["files"], op: "write", path: target(f.path), taskId: b.taskId });
      // Izin tertulis dari owner cukup buat hasil yang udah diterima, tapi nggak buat Vault atau folder baca doang.
      if (v.verdict === "deny" || (v.verdict === "ask" && v.how === "folder")) throw new BadAction(`${short(f.path)} nggak bisa ditimpa. ${v.why} Pakai pilihan salinan.`);
    }
    // Yang mau ketimpa disimpan dulu, jadi pemulihannya sendiri bisa dibatalin.
    const over = how === "place" ? todo.filter((f) => f.state === "changed").map((f) => f.path) : [];
    if (over.length) await this.create({ id: b.taskId, briefVersion: b.briefVersion }, b.stage, over, `Sebelum pemulihan ${b.id}`, { auto: true, big: true });
    for (const f of todo) {
      const to = target(f.path);
      await mkdir(dirname(to), { recursive: true });
      const tmp = `${to}.duo-${randomUUID().slice(0, 6)}`;
      await copyFile(this.object(f.hash), tmp, constants.COPYFILE_FICLONE);
      await chmod(tmp, 0o644);
      await rename(tmp, to);
      if ((await sha256(to)) !== f.hash) throw new Error(`${short(to)} nggak cocok sesudah dipulihin.`);
    }
    return { files: todo.length, at: how === "copy" ? base : "tempat asalnya" };
  }

  async remove(id: string) {
    const b = this.need(id);
    this.store.dropBackup(id);
    const used = new Set(this.store.backups().flatMap((x) => x.files.map((f) => f.hash)));
    for (const f of b.files) if (!used.has(f.hash)) await rm(this.object(f.hash), { force: true });
    await rm(`${this.dir}/daftar/${id}.json`, { force: true });
    this.changed();
  }

  need(id: string): Backup {
    const b = this.store.backups().find((x) => x.id === id);
    if (!b) throw new BadAction("Backup itu nggak ketemu.");
    return b;
  }
}
