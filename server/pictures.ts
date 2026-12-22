import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { plain, refsIn } from "../refs.ts";
import type { Picture } from "../shared.ts";
import { DATA, WORKSPACE } from "./config.ts";
import { BadAction } from "./errors.ts";
import type { Store } from "./store.ts";

const HOME = homedir();
const MAX_LOCAL = 50 * 1024 * 1024;
const MAX_REMOTE = 20 * 1024 * 1024;
const SYSTEM = /^\/(System|Library|usr|bin|sbin|etc|dev|cores|opt|Applications|private\/(etc|var\/(?!folders\/)))(\/|$)/;

/** Jenis gambar dari isinya, bukan dari nama file. SVG nggak diterima karena bisa bawa script. */
export function imageType(b: Buffer): "png" | "jpg" | "gif" | "webp" | null {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (/^GIF8[79]a/.test(b.toString("latin1", 0, 6))) return "gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);
const short = (path: string) => (inside(path, HOME) ? `~${path.slice(HOME.length)}` : path);

/** Folder yang boleh ditawarin ke owner buat satu gambar, dari yang paling sempit. */
export function choices(real: string): string[] {
  const out: string[] = [];
  const first = dirname(real);
  const least = (dir: string) => (inside(dir, HOME) ? HOME.split(sep).length + 1 : dir.startsWith("/Volumes/") ? 2 : first.split(sep).length - 1);
  if (first === HOME || first === "/" || SYSTEM.test(`${first}/`)) return [];
  const own = inside(first, HOME) ? first.slice(HOME.length + 1).split(sep) : first.split(sep);
  if (own.some((p) => p.startsWith(".")) || (inside(first, HOME) && own[0] === "Library")) return [];
  for (let dir = first; dir.split(sep).length > least(dir) || dir === first; dir = dirname(dir)) out.push(dir);
  return out;
}

/** Peta alamat ke file di Mac ini. Kosong kalau bukan file lokal. */
export function localPaths(to: string): string[] {
  const names = [...new Set([to, plain(to)])];
  return names.flatMap((n) => {
    if (/^file:/i.test(n)) {
      try {
        return [fileURLToPath(n)];
      } catch {
        return [];
      }
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(n) || n.startsWith("//") || n.startsWith("#") || n.includes("\0")) return [];
    return [n.startsWith("~/") ? `${HOME}${n.slice(1)}` : isAbsolute(n) ? resolve(n) : resolve(WORKSPACE, n)];
  });
}

/**
 * Gambar yang disebut di pesan. Halaman app nggak bisa minta path sembarangan: alamatnya harus beneran ada
 * di pesan itu, folder aslinya harus udah diizinin owner, dan isinya harus gambar. Yang udah kebaca disalin
 * ke data/media, jadi tetap tampil walau file aslinya pindah.
 */
export class Pictures {
  private reading = new Map<string, Promise<Buffer>>();
  private work: string;

  constructor(private store: Store, private changed: () => void = () => {}, private get: typeof fetch = fetch) {
    this.work = realpathSync(WORKSPACE);
  }

  folders(): string[] {
    return this.store.get<string[]>("folders") ?? [];
  }

  hosts(): string[] {
    return this.store.get<string[]>("hosts") ?? [];
  }

  async state(eventId: number, src: string): Promise<Picture> {
    const to = this.find(eventId, src, true);
    const key = `pic:${eventId}:${to}`;
    const kept = this.store.get<{ media: string; name: string; path: string | null }>(key);
    if (kept && existsSync(`${DATA}/media/${kept.media}`)) return { state: "ready", ...kept };
    const out = /^https?:/i.test(to) ? await this.remote(to) : await this.local(to);
    if (out.state === "ready") this.store.set(key, { media: out.media, name: out.name, path: out.path });
    return out;
  }

  /** Simpan gambar di pesan baru secepatnya, sebelum file-nya sempat berubah. */
  capture(eventId: number, text: string) {
    for (const r of refsIn(text)) if (r.image && !/^https?:/i.test(r.to)) this.state(eventId, r.to).catch(() => {});
  }

  /** Owner ngizinin satu folder. Pilihannya cuma folder yang beneran nyimpen gambar itu. */
  async allow(eventId: number, src: string, folder: string) {
    const real = await this.real(this.find(eventId, src, true));
    if (!real || !choices(real).includes(folder)) throw new BadAction("Folder itu nggak bisa diizinin buat gambar ini.");
    this.store.set("folders", [...new Set([...this.folders(), folder])]);
    this.changed();
  }

  allowHost(eventId: number, src: string) {
    const host = secure(this.find(eventId, src, true));
    if (!host) throw new BadAction("Cuma gambar dari alamat https biasa yang bisa dimuat.");
    this.store.set("hosts", [...new Set([...this.hosts(), host.hostname])]);
    this.changed();
  }

  revoke(what: string) {
    this.store.set("folders", this.folders().filter((f) => f !== what));
    this.store.set("hosts", this.hosts().filter((h) => h !== what));
    this.changed();
  }

  /** Tunjukin di Finder. File-nya nggak pernah dibuka atau dijalanin. */
  async reveal(eventId: number, src: string) {
    const real = await this.real(this.find(eventId, src, false));
    if (!real) throw new BadAction("File-nya udah nggak ada di tempat asalnya.");
    show(real);
  }

  /** Alamat persis seperti di pesan. Yang nggak ada di pesan ditolak. */
  private find(eventId: number, src: string, image: boolean): string {
    const e = this.store.event(eventId);
    const ref = e && refsIn(e.text).find((r) => (!image || r.image) && plain(r.to) === plain(src));
    if (!ref) throw new BadAction("Alamat itu nggak ada di pesannya.");
    return ref.to;
  }

  private async real(to: string): Promise<string | null> {
    for (const p of localPaths(to)) {
      const real = await realpath(p).catch(() => null);
      if (real) return real;
    }
    return null;
  }

  private async local(to: string): Promise<Picture> {
    const paths = localPaths(to);
    if (!paths.length) return { state: "blocked", why: "Alamat gambarnya nggak didukung." };
    const real = await this.real(to);
    if (!real) return { state: "missing", path: short(paths.at(-1)!) };
    const roots = [this.work, ...this.folders()];
    if (!roots.some((r) => inside(real, r))) {
      if (paths.some((p) => roots.some((r) => inside(p, r)))) return { state: "blocked", why: `Ini jalan pintas ke luar folder yang diizinin: ${short(real)}` };
      const folders = choices(real);
      if (!folders.length) return { state: "blocked", why: `Folder ini nggak bisa dibuka dari Duo Studio: ${short(dirname(real))}` };
      return { state: "locked", folders: folders.map((path) => ({ path, label: short(path) })) };
    }
    try {
      const info = await stat(real);
      if (!info.isFile()) return { state: "blocked", why: "Itu bukan file gambar." };
      if (info.size > MAX_LOCAL) return { state: "blocked", why: "Gambarnya lebih dari 50 MB." };
      const job = this.read(real);
      // Lama kalau file-nya masih di iCloud, atau macOS lagi nanya izin folder. Baca di belakang, halaman nanya lagi nanti.
      const fast = await Promise.race([job.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 800))]);
      if (!fast) return { state: "cloud", path: short(real) };
      return this.keep(await job, basename(real), real);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") return { state: "denied", path: short(dirname(real)) };
      if (code === "ENOENT") return { state: "missing", path: short(real) };
      return { state: "blocked", why: "File-nya gagal dibaca. Kalau disimpan di iCloud, cek koneksi internet." };
    }
  }

  private read(path: string): Promise<Buffer> {
    const old = this.reading.get(path);
    if (old) return old;
    const job = readFile(path).finally(() => this.reading.delete(path));
    job.catch(() => {});
    this.reading.set(path, job);
    return job;
  }

  private async remote(to: string): Promise<Picture> {
    const url = secure(to);
    if (!url) return { state: "blocked", why: "Cuma gambar dari alamat https biasa yang bisa dimuat." };
    if (!this.hosts().includes(url.hostname)) return { state: "remote", host: url.hostname };
    const got = await this.download(to);
    return Buffer.isBuffer(got) ? this.keep(got, basename(url.pathname) || url.hostname, null) : got;
  }

  /** Ambil satu gambar yang barusan diizinin owner lewat klik. Situsnya nggak ikut diizinin buat seterusnya. */
  async grab(to: string): Promise<Buffer> {
    const got = await this.download(to);
    if (!Buffer.isBuffer(got)) throw new BadAction(got.state === "blocked" ? got.why : "Gambarnya nggak bisa diambil dari alamat itu.");
    if (!imageType(got)) throw new BadAction("Isi alamat itu bukan gambar.");
    return got;
  }

  private async download(to: string): Promise<Buffer | Extract<Picture, { state: "blocked" | "missing" }>> {
    let url = secure(to);
    if (!url) return { state: "blocked", why: "Cuma gambar dari alamat https biasa yang bisa dimuat." };
    try {
      const signal = AbortSignal.timeout(15_000);
      for (let hop = 0; hop < 4; hop++) {
        const res = await this.get(url, { redirect: "manual", signal, headers: { accept: "image/*", "user-agent": "DuoStudio" } });
        const next = res.status >= 300 && res.status < 400 && res.headers.get("location");
        if (next) {
          await res.body?.cancel();
          url = secure(new URL(next, url).href);
          if (!url) break;
          continue;
        }
        if (!res.ok || !res.body) return { state: "missing", path: to };
        const parts: Uint8Array[] = [];
        let size = 0;
        for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
          size += part.length;
          if (size > MAX_REMOTE) return { state: "blocked", why: "Gambarnya lebih dari 20 MB." };
          parts.push(part);
        }
        return Buffer.concat(parts);
      }
      return { state: "blocked", why: "Alamatnya dialihin ke tempat yang nggak aman." };
    } catch {
      return { state: "missing", path: to };
    }
  }

  private keep(data: Buffer, name: string, path: string | null): Picture {
    const ext = imageType(data);
    if (!ext) return { state: "blocked", why: "Isinya bukan PNG, JPG, WebP, atau GIF." };
    const media = `${createHash("sha256").update(data).digest("hex")}.${ext}`;
    if (!existsSync(`${DATA}/media/${media}`)) writeFileSync(`${DATA}/media/${media}`, data);
    return { state: "ready", media, name: extname(name) ? name : `${name}.${ext}`, path };
  }
}

/** https ke nama domain biasa. Alamat IP dan jaringan lokal ditolak. */
function secure(to: string): URL | null {
  try {
    const u = new URL(to);
    const h = u.hostname;
    const odd = /^[\d.]+$|^\[|^localhost$|\.(localhost|local|internal|lan|home|test)$/i.test(h) || !h.includes(".");
    return u.protocol === "https:" && !u.port && !u.username && !odd ? u : null;
  } catch {
    return null;
  }
}

/** Catatan Vault dibuka di Obsidian kalau ada. Sisanya ditunjukin di Finder, jadi nggak ada file yang kejalanin. */
export function openSource(path: string, vault: boolean) {
  if (!vault) return void show(path);
  execFile("/usr/bin/open", [`obsidian://open?path=${encodeURIComponent(path)}`], (e) => e && show(path));
}

export const show = (path: string) => execFile("/usr/bin/open", ["-R", path], () => {});
