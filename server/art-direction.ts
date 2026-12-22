import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DATA, WORKSPACE } from "./config.ts";

const FILE = `${WORKSPACE}/ART_DIRECTION.md`;

const TEMPLATE = `# Arah visual

Isi file ini dengan gaya game lu, atau minta ChatGPT nyusun lewat obrolan. ChatGPT baca ini setiap bikin brief baru.

- Mood:
- Palet warna:
- Bentuk dan proporsi:
- Material dan tekstur:
- Referensi:
- Yang harus dihindari:
`;

export function ensureArtDirection() {
  if (!existsSync(FILE)) writeFileSync(FILE, TEMPLATE);
}

export function readArtDirection(): string {
  try {
    return readFileSync(FILE, "utf8");
  } catch {
    return "(belum ada)";
  }
}

/** Ganti isinya, dan simpan versi lama di data/art-direction. */
export function saveArtDirection(text: string) {
  if (existsSync(FILE)) {
    mkdirSync(`${DATA}/art-direction`, { recursive: true });
    renameSync(FILE, `${DATA}/art-direction/${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  }
  writeFileSync(FILE, text.endsWith("\n") ? text : `${text}\n`);
}
