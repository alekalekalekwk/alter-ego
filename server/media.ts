import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname } from "node:path";
import type { Artifact } from "../shared.ts";
import { DATA } from "./config.ts";

const KINDS: Record<string, [Artifact["kind"], string]> = {
  ".png": ["image", "image/png"], ".jpg": ["image", "image/jpeg"], ".jpeg": ["image", "image/jpeg"], ".webp": ["image", "image/webp"], ".gif": ["image", "image/gif"],
  ".mp3": ["audio", "audio/mpeg"], ".wav": ["audio", "audio/wav"], ".ogg": ["audio", "audio/ogg"],
  ".mp4": ["video", "video/mp4"], ".webm": ["video", "video/webm"], ".mov": ["video", "video/quicktime"],
  ".glb": ["model", "model/gltf-binary"],
};
const MAX = 512 * 1024 * 1024;

type Meta = Pick<Artifact, "stage" | "attempt" | "source"> & { name?: string; at?: number; clip?: Artifact["clip"] };

/**
 * Simpan salinan versi ini, supaya revisi berikutnya nggak ngubah bukti yang lama. Di APFS salinannya
 * kloning, jadi hampir nggak makan tempat.
 */
export function keep(path: string, meta: Meta): Artifact | null {
  const { size } = statSync(path);
  if (size > MAX) return null;
  const ext = extname(path).toLowerCase();
  const kind = KINDS[ext]?.[0] ?? "file";
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
  // Selain media, cukup dicatat identitasnya. Isinya tetap dibuka dari folder project.
  const media = kind === "file" ? "" : `${hash}${ext}`;
  if (media && !existsSync(`${DATA}/media/${media}`)) copyFileSync(path, `${DATA}/media/${media}`, constants.COPYFILE_FICLONE);
  return { id: randomUUID().slice(0, 8), name: meta.name ?? basename(path), kind, media, hash, size, stage: meta.stage, attempt: meta.attempt, source: meta.source, at: meta.at ?? Date.now(), ...(meta.clip && { clip: meta.clip }) };
}

/** Gambar dari hasil tool yang udah ada di data/images. */
export function keepMedia(name: string, meta: Meta): Artifact | null {
  const path = `${DATA}/images/${name}`;
  return existsSync(path) ? keep(path, meta) : null;
}

const NAME = /^[0-9a-f]{64}\.[a-z0-9]{2,5}$/;

/** Kirim media, termasuk sepotong-sepotong: tanpa Range, video nggak bisa digeser. */
export function sendMedia(req: IncomingMessage, res: ServerResponse, name: string): boolean {
  const path = `${DATA}/media/${name}`;
  const mime = KINDS[extname(name)]?.[1];
  if (!NAME.test(name) || !mime || !existsSync(path)) return false;
  const { size } = statSync(path);
  const head = { "content-type": mime, "x-content-type-options": "nosniff", "accept-ranges": "bytes", "cache-control": "private, max-age=31536000, immutable" };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (!range || (!range[1] && !range[2])) {
    res.writeHead(200, { ...head, "content-length": size });
    createReadStream(path).pipe(res);
    return true;
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end || start >= size) {
    res.writeHead(416, { "content-range": `bytes */${size}` }).end();
    return true;
  }
  res.writeHead(206, { ...head, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}` });
  createReadStream(path, { start, end }).pipe(res);
  return true;
}
