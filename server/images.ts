import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { DATA } from "./config.ts";
import { BadAction } from "./errors.ts";

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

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

/** Foto iPhone. Browser nggak bisa buka formatnya, jadi diubah di Mac ini pakai alat bawaan macOS. */
export const isHeic = (b: Buffer) => b.toString("latin1", 4, 8) === "ftyp" && /^(hei[cxms]|hev[cxms]|mif1|msf1)$/.test(b.toString("latin1", 8, 12));

export async function heicToJpeg(data: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(`${tmpdir()}/duo-heic-`);
  try {
    await writeFile(`${dir}/a.heic`, data);
    await promisify(execFile)("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "92", `${dir}/a.heic`, "--out", `${dir}/a.jpg`], { timeout: 30_000 });
    return await readFile(`${dir}/a.jpg`);
  } catch {
    throw new BadAction("Foto HEIC-nya rusak atau nggak bisa diubah ke JPG.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
