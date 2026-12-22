import { writeFileSync } from "node:fs";

const HOSTS = new Set(["elevenlabsusercontent.com", "storage.googleapis.com"]);
const MAX_BYTES = 50 * 1024 * 1024;

/**
 * Ambil link audio dari hasil tool ElevenLabs, per generation_id. Link sengaja nggak diambil
 * dari tulisan AI: panjang, gampang salah salin, dan bisa ngarah ke mana aja.
 */
export function collectAudio(result: any, into: Map<string, string[]>) {
  const payloads = [result?.structuredContent];
  for (const c of result?.content ?? []) {
    if (c?.type !== "text") continue;
    try {
      payloads.push(JSON.parse(c.text));
    } catch {
      // Bukan JSON, berarti bukan hasil generate.
    }
  }
  for (const p of payloads) {
    for (const m of Array.isArray(p?.media) ? p.media : []) {
      if (m?.kind !== "audio" || typeof m.generation_id !== "string") continue;
      const fallback = (p.generation_links ?? []).find((l: any) => l?.generation_id === m.generation_id)?.fallback_download_url;
      const urls = [m.master_url, m.url, fallback].filter((u): u is string => typeof u === "string" && trusted(u));
      if (urls.length) into.set(m.generation_id, urls);
    }
  }
}

function trusted(url: string) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export async function downloadAudio(urls: string[], path: string, signal: AbortSignal) {
  let last: unknown;
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), redirect: "error" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error("file kegedean");
      const data = Buffer.from(await res.arrayBuffer());
      if (!data.length || data.length > MAX_BYTES) throw new Error("ukuran file nggak wajar");
      return writeFileSync(path, data);
    } catch (e) {
      signal.throwIfAborted();
      last = e;
    }
  }
  throw new Error(`Audio dari ElevenLabs gagal diunduh: ${last instanceof Error ? last.message : last}`);
}
