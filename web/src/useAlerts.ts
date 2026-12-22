import { useEffect, useRef, useState } from "react";
import { type Snapshot, WAITING } from "../../shared.ts";

export interface Need {
  key: string;
  threadId: string;
  text: string;
}

/** Semua yang lagi nunggu owner, yang paling nahan kerjaan duluan. */
export function needs(s: Snapshot): Need[] {
  const out: Need[] = [];
  const title = (id: string) => s.tasks.find((t) => t.id === id)?.title ?? "";
  for (const a of s.actions) {
    if (a.status === "pending") out.push({ key: a.id, threadId: a.threadId, text: `Izin: ${a.claim?.summary ?? title(a.taskId)}` });
  }
  const LABEL = { brief_ready: "Brief siap dicek", result_ready: "Hasil siap dicek", reconcile: "Ada aksi yang perlu dicek", failed: "Task gagal" } as Record<string, string>;
  for (const t of s.tasks) {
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

  return { canAsk: supported && permission === "default", ask: () => void Notification.requestPermission().then(setPermission) };
}
