import { randomUUID } from "node:crypto";
import { copyFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { DATA } from "./config.ts";

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const KINDS: Record<string, "image" | "audio"> = { ".png": "image", ".jpg": "image", ".webp": "image", ".mp3": "audio", ".wav": "audio", ".ogg": "audio" };

/** Simpan gambar base64 dari hasil tool, balikin nama filenya. */
export function saveImage(base64: string, mime: string): string | null {
  const ext = EXT[mime];
  if (!ext) return null;
  const name = `${randomUUID()}.${ext}`;
  writeFileSync(`${DATA}/images/${name}`, Buffer.from(base64, "base64"));
  return name;
}

/** Salin gambar atau audio ke riwayat, supaya revisi berikutnya nggak ngubah tampilan yang lama. */
export function snapshotMedia(path: string): { kind: "image" | "audio"; name: string } | null {
  const ext = extname(path).toLowerCase();
  const kind = KINDS[ext];
  if (!kind) return null;
  const name = `${randomUUID()}${ext}`;
  copyFileSync(path, `${DATA}/images/${name}`);
  return { kind, name };
}
