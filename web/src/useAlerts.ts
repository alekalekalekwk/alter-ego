import { useEffect, useRef, useState } from "react";
import { needs, type Snapshot } from "../../shared.ts";
import { onEvent } from "./useStudio.ts";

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
        new Notification("Duo Studio", { body: `${n.kind}: ${n.title}` }).onclick = () => {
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
