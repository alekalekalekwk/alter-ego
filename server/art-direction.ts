import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DATA, WORKSPACE } from "./config.ts";

const FILE = `${WORKSPACE}/ART_DIRECTION.md`;
const OLD = `${DATA}/art-direction`;

const TEMPLATE = `# Arah visual

Isi file ini dengan gaya game lu, atau minta ChatGPT nyusun lewat obrolan. Semua peran baca ini waktu ngerjain task.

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
    mkdirSync(OLD, { recursive: true });
    renameSync(FILE, `${OLD}/${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  }
  writeFileSync(FILE, text.endsWith("\n") ? text : `${text}\n`);
}

const NAME = /^[\dTZ-]+\.md$/;

export function oldVersions(): string[] {
  return existsSync(OLD) ? readdirSync(OLD).filter((f) => NAME.test(f)).sort().reverse() : [];
}

export function readOldVersion(name: string): string | null {
  return NAME.test(name) && existsSync(`${OLD}/${name}`) ? readFileSync(`${OLD}/${name}`, "utf8") : null;
}
