/**
 * Usulan tambahan buat catatan di Vault. Modul ini sengaja nggak punya kode buat nulis ke Vault:
 * hasilnya cuma pratinjau yang bisa disalin owner.
 */
import { readFileSync } from "node:fs";
import type { NoteProposal, Task } from "../shared.ts";
import { sha } from "./facts.ts";
import type { Library } from "./library.ts";
import type { Store } from "./store.ts";

const KEY = "memory:proposals";
const pad = (n: number) => String(n).padStart(2, "0");

export const proposals = (store: Store) => store.get<NoteProposal[]>(KEY) ?? [];

export function dismiss(store: Store, id: string) {
  store.set(KEY, proposals(store).map((p) => (p.id === id ? { ...p, status: "dismissed" } : p)));
}

export function propose(store: Store, library: Library, t: Task) {
  const vault = library.settings.sources.find((s) => s.kind === "vault");
  if (!vault || !t.brief) return;
  const now = new Date();
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const criteria = t.brief.criteria.map((c) => ({ ...c, check: t.checks[c.id] }));
  const done = criteria.filter((c) => c.check?.status === "pass");
  const open = criteria.filter((c) => !["pass", "na"].includes(c.check?.status ?? "untested"));
  const files = t.artifacts.filter((a) => a.kind !== "image" && !a.stage.startsWith("v"));
  const worked = [...new Set(t.stages.filter((s) => s.attempt).map((s) => s.role))];
  const log = [
    `## ${t.title} • Duo Studio`,
    `${t.brief.goal} Status: ${t.state === "done" ? "diterima owner" : "desain diterima, integrasi ditahan"}. Brief v${t.briefVersion}, dikerjain ${worked.join(", ") || "belum ada"}. Task ${t.id}.`,
    ...(done.length ? ["", "Lulus:", ...done.map((c) => `- ${c.text}${c.check!.note ? ` (${c.check!.note})` : ""}`)] : []),
    ...(open.length ? ["", "Belum lulus atau belum diuji:", ...open.map((c) => `- ${c.text}${c.check?.note ? ` (${c.check.note})` : ""}`)] : []),
    ...(files.length ? ["", "File:", ...files.map((a) => `- \`${a.name}\`, sha256 ${a.hash.slice(0, 12)}`)] : []),
  ];
  const root = vault.path;
  const read = (path: string) => {
    try {
      return readFileSync(`${root}/${path}`, "utf8");
    } catch {
      return null;
    }
  };
  const make = (path: string, title: string, add: string[]): NoteProposal => {
    const old = read(path);
    return { id: sha(`${t.id}:${path}:${t.briefVersion}:${t.state}`).slice(0, 12), taskId: t.id, title, path, isNew: old === null, after: (old ?? "").trimEnd().split("\n").slice(-3), add, at: Date.now(), status: "open" };
  };
  const folder = library.settings.logs.find((l) => !l.endsWith(".md"));
  const todo = library.settings.logs.find((l) => l.endsWith(".md"));
  const list = [
    folder && make(`${folder}/${today}.md`, "Log harian", log),
    todo && open.length > 0 && make(todo, "Sisa kerjaan", [`## ${t.title} (${today}, Duo Studio)`, ...open.map((c) => `- [ ] ${c.text}`)]),
  ].filter((p): p is NoteProposal => Boolean(p));
  const ids = new Set(list.map((p) => p.id));
  store.set(KEY, [...proposals(store).filter((p) => !ids.has(p.id)), ...list].slice(-40));
}
