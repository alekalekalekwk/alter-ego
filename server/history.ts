import type { ChatLine, OldChat } from "../shared.ts";

/** Berapa giliran terakhir yang ditampilin. Ingatan AI-nya tetap utuh, ini cuma buat dibaca user. */
export const SHOWN_TURNS = 15;
const MAX_LINE = 4_000;

/** Buang tag dan catatan sistem yang nyelip di pesan, sisain yang ditulis orangnya. */
export function cleanText(raw: string): string {
  const text = raw
    .replace(/<(system-reminder|command-[a-z-]+|local-command-[a-z-]+|task-notification)\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(/<\/?pasted_content\b[^>]*>/g, "")
    // Catatan lampiran dari Codex. Yang ditulis user ada di bawah "My request".
    .replace(/^\s*# Files (?:mentioned|pasted) by the user:[\s\S]*?\n## My request[^\n]*\n/, "")
    // Gambarnya ada di disk, nggak bisa dibuka dari halaman app.
    .replace(/!\[([^\]]*)\]\((?!https?:)[^)]*\)/g, (_, alt) => `_(gambar${alt ? `: ${alt}` : ""})_`)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text;
}

export function titleOf(name: string | null | undefined, preview: string | null | undefined): string {
  const line = cleanText(name || preview || "")
    .split("\n")
    .map((l) => l.replace(/^[#\s"]+/, "").trim())
    .find((l) => l && !/^Files (pasted|mentioned) by the user/i.test(l));
  return (line ?? "Tanpa judul").slice(0, 90);
}

/** Satu jawaban per pesan user: yang terakhir. Komentar di tengah kerjaan nggak ikut. */
export function lastAnswers(lines: ChatLine[]): ChatLine[] {
  return lines.filter((l, i) => l.text && (l.lane === "lu" || lines[i + 1]?.lane !== l.lane));
}

export function lastTurns(lines: ChatLine[]): ChatLine[] {
  const starts = lines.flatMap((l, i) => (l.lane === "lu" ? [i] : []));
  return lines.slice(starts.at(-SHOWN_TURNS) ?? 0);
}

export const newestFirst = (a: OldChat, b: OldChat) => b.at - a.at;
