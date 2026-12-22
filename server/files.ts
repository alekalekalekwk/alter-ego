import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";

export async function sha256(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest("hex");
}

export interface FileInfo {
  path: string;
  size: number;
  mtime: number;
}

/** Semua file di bawah path ini. Symlink nggak diikutin, jadi nggak bisa keluar dari foldernya. */
export async function listFiles(path: string, max = 5_000, skip: (path: string) => boolean = () => false): Promise<FileInfo[]> {
  const info = await stat(path);
  if (info.isFile()) return [{ path, size: info.size, mtime: info.mtimeMs }];
  const out: FileInfo[] = [];
  const walk = async (dir: string) => {
    for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const at = `${dir}/${e.name}`;
      if (e.name === ".DS_Store" || e.name === "__pycache__" || skip(at)) continue;
      if (e.isDirectory()) await walk(at);
      else if (e.isFile()) {
        if (out.length >= max) throw new Error(`Isinya lebih dari ${max} file. Pilih folder yang lebih kecil.`);
        const s = await stat(at);
        out.push({ path: at, size: s.size, mtime: s.mtimeMs });
      }
    }
  };
  await walk(path);
  return out;
}

export const sizeText = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
