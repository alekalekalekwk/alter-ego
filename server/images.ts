import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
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

const SIGNATURES: [string, (b: Buffer) => boolean][] = [
  ["image/png", (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image/jpeg", (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))],
  ["image/webp", (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"],
];

/** Simpan gambar dari user. Jenisnya dilihat dari isi, bukan dari kata pengirim. */
export function saveUpload(data: Buffer): string | null {
  const mime = SIGNATURES.find(([, match]) => match(data))?.[0];
  return mime ? saveImage(data.toString("base64"), mime) : null;
}

const NAME = /^[0-9a-f-]{36}\.(png|jpg|webp)$/;
export const isImage = (name: string) => NAME.test(name) && existsSync(`${DATA}/images/${name}`);
export const imagePath = (name: string) => `${DATA}/images/${name}`;

export function readImage(name: string) {
  const mime = Object.entries(EXT).find(([, ext]) => name.endsWith(`.${ext}`))![0];
  return { mime: mime as "image/png" | "image/jpeg" | "image/webp", data: readFileSync(imagePath(name)).toString("base64") };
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
