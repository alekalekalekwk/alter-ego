/** Impor riwayat produksi lama. Selalu lewat pilihan dan pratinjau owner, dan chat aslinya cuma dibaca. */
import type { ChatPreview, OldChat } from "../shared.ts";
import type { Worker } from "./agents.ts";
import { type Chunk, factsIn, parse, redact, sha } from "./facts.ts";
import { cleanText } from "./history.ts";
import type { Library } from "./library.ts";

type Via = "codex" | "claude";
/** Giliran terbaru yang dibaca per chat. */
const MAX_TURNS = 400;

export class History {
  private ready = new Map<string, { preview: ChatPreview; chunks: Chunk[] }>();

  constructor(private workers: Record<Via, Worker>, private library: Library) {}

  /** Daftar chat di Mac ini. Yang judul atau foldernya nyebut proyek ditandai, tapi nggak ada yang kepilih sendiri. */
  async list(from: number, to: number): Promise<{ chats: (OldChat & { via: Via; likely: boolean; imported: boolean })[]; problems: string[] }> {
    const problems: string[] = [];
    const all = await Promise.all((["codex", "claude"] as const).map(async (via) => {
      try {
        return (await this.workers[via].oldChats()).map((c) => ({ ...c, via }));
      } catch (e) {
        problems.push(`Chat ${via === "codex" ? "ChatGPT" : "Claude"} nggak kebaca: ${e instanceof Error ? e.message : e}`);
        return [];
      }
    }));
    const have = new Set((this.library.db.prepare("SELECT path FROM docs WHERE source = 'import'").all() as { path: string }[]).map((r) => r.path));
    const { places, sources } = this.library.settings;
    // Chat yang folder kerjanya tempat sumber memory kesimpan. Folder umum kayak home nggak dihitung.
    const near = (folder: string) => folder.split("/").length > 4 && sources.some((s) => s.path.startsWith(`${folder}/`));
    return {
      problems,
      chats: all.flat().filter((c) => c.at >= from && c.at <= to).sort((a, b) => b.at - a.at).map((c) => ({
        ...c, imported: have.has(`${c.via}:${c.id}`),
        likely: near(c.folder) || this.library.topicsIn(c.title, true).length > 0 || places.some((p) => c.title.toLowerCase().includes(p.toLowerCase())),
      })),
    };
  }

  async preview(via: Via, id: string): Promise<ChatPreview> {
    const { title, at, lines, partial } = await this.workers[via].transcript(id, MAX_TURNS);
    const skip = this.library.settings.skipText.map((r) => new RegExp(r, "i"));
    const has = this.library.db.prepare("SELECT 1 FROM chunks c JOIN docs d ON d.id = c.doc WHERE c.hash = ? AND NOT (d.source = 'import' AND d.path = ?)");
    const counts = { milestone: 0, decision: 0, todo: 0, file: 0 };
    const chunks: Chunk[] = [];
    const seen = new Set<string>();
    const topics = new Set<string>();
    const files = new Set<string>();
    let same = 0;
    let skipped = 0;
    for (const l of lines) {
      const text = redact(cleanText(l.text, 20_000));
      if (text.length < 60) continue;
      if (skip.some((r) => r.test(text))) {
        skipped++;
        continue;
      }
      for (const c of parse(text, "", l.at).chunks) {
        const about = this.library.topicsIn(`${c.heading}\n${c.text}`);
        // Yang nggak nyebut topik proyek dianggap obrolan lain, jadi nggak ikut.
        if (!about.length) {
          skipped++;
          continue;
        }
        const key = sha(c.text);
        if (seen.has(key)) continue;
        seen.add(key);
        if (has.get(key, `${via}:${id}`)) {
          same++;
          continue;
        }
        about.forEach((t) => topics.add(t.name));
        const chunk = { heading: [l.lane === "lu" ? "Owner bilang" : `Jawaban ${via === "codex" ? "ChatGPT" : "Claude"} (klaim AI)`, c.heading].filter(Boolean).join(" › "), text: c.text, date: l.at };
        chunks.push(chunk);
        for (const f of factsIn(chunk, false, [])) if (f.kind in counts) counts[f.kind as keyof typeof counts]++;
        if (factsIn(chunk, true, []).some((f) => f.kind === "milestone" && f.code)) counts.milestone++;
        for (const p of c.text.match(/\/Users\/[^\s`"')\]]+\.\w{2,6}/g) ?? []) files.add(p);
      }
    }
    counts.file = files.size;
    const preview: ChatPreview = {
      via, id, title, at, messages: lines.length, relevant: chunks.length, same, skipped, counts, topics: [...topics].slice(0, 12), partial,
      samples: chunks.slice(-3).map((c) => `${c.heading}: ${c.text.replace(/\s+/g, " ").slice(0, 160)}`),
    };
    this.ready.set(`${via}:${id}`, { preview, chunks });
    return preview;
  }

  /** Cuma nyimpen yang udah dilihat owner di pratinjau. */
  add(via: Via, id: string): { added: number; same: number } | null {
    const key = `${via}:${id}`;
    const r = this.ready.get(key);
    if (!r?.chunks.length) return null;
    this.ready.delete(key);
    return this.library.addImport(key, `Chat ${via === "codex" ? "ChatGPT" : "Claude"} "${r.preview.title}"`, r.chunks);
  }
}
