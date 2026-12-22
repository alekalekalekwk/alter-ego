import { useEffect, useRef, useState } from "react";
import { type Snapshot, WAITING } from "../../shared.ts";
import { onEvent } from "./useStudio.ts";

export interface Need {
  key: string;
  threadId: string;
  text: string;
  /** Buat izin: langsung ke lembarnya, dan siapa yang minta. */
  actionId?: string;
  who?: string;
}

/** Semua yang lagi nunggu owner, yang paling nahan kerjaan duluan. */
export function needs(s: Snapshot): Need[] {
  const out: Need[] = [];
  const title = (id: string) => s.tasks.find((t) => t.id === id)?.title ?? "";
  for (const a of s.actions) {
    if (a.status === "pending") out.push({ key: a.id, threadId: a.threadId, actionId: a.id, who: a.role, text: `Izin: ${a.claim?.summary ?? title(a.taskId)}` });
  }
  const LABEL = { brief_ready: "Brief siap dicek", result_ready: "Hasil siap dicek", reconcile: "Ada aksi yang perlu dicek", failed: "Task gagal" } as Record<string, string>;
  for (const t of s.tasks) {
    if (t.state === "held" && t.block) out.push({ key: `${t.id}:block:${t.block.at}`, threadId: t.threadId, text: `Ketahan: ${t.title}. ${t.block.need}` });
    if (WAITING.includes(t.state)) out.push({ key: `${t.id}:${t.state}:${t.briefVersion}:${t.reviews.length}`, threadId: t.threadId, text: `${LABEL[t.state]}: ${t.title}` });
  }
  return out;
}

/** Jumlah giliran owner di judul jendela, dan notifikasi macOS kalau app-nya lagi nggak dilihat. */
export function useAlerts(snapshot: Snapshot | null) {
  const supported = "Notification" in window;
  const [permission, setPermission] = useState(supported ? Notification.permission : "denied");
  const known = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!snapshot) return;
    const now = needs(snapshot);
    document.title = now.length ? `(${now.length}) Duo Studio` : "Duo Studio";
    // Yang udah nunggu sejak halaman dibuka nggak perlu dikabarin lagi.
    if (known.current && permission === "granted" && !document.hasFocus()) {
      for (const n of now) {
        if (known.current.has(n.key)) continue;
        new Notification("Duo Studio", { body: n.text }).onclick = () => {
          window.focus();
          location.hash = n.threadId;
        };
      }
    }
    known.current = new Set(now.map((n) => n.key));
  }, [snapshot, permission]);

  // Kabar penting dari tim. Langkah tool nggak pernah dikabarin, dan kabar satu task saling gantiin.
  const now = useRef(snapshot);
  now.current = snapshot;
  useEffect(() => onEvent((e) => {
    const s = now.current;
    if (!s || !e.meta || permission !== "granted" || document.hasFocus() || Date.now() - e.at > 60_000) return;
    const name = (id: string) => s.roles.find((r) => r.id === id)?.name ?? id;
    const title = s.tasks.find((t) => t.id === e.meta!.taskId)?.title ?? "";
    const pics = e.meta.artifacts.length > 0;
    const body = e.meta.type === "result" ? `${name(e.meta.from)} selesai: ${title}${pics ? ". Hasilnya bisa dilihat" : ""}` : e.meta.type === "review" ? `ChatGPT selesai ngecek: ${title}` : e.meta.type === "blocked" ? `${name(e.meta.room ?? e.lane)} ketahan: ${title}` : null;
    if (!body) return;
    new Notification("Duo Studio", { body, tag: `${e.meta.taskId}` }).onclick = () => {
      window.focus();
      location.hash = e.meta!.type === "review" ? (e.meta!.threadId ?? s.main) : (s.threads.find((t) => t.role === e.meta!.room)?.id ?? s.main);
    };
  }), [permission]);

  return { canAsk: supported && permission === "default", ask: () => void Notification.requestPermission().then(setPermission) };
}
