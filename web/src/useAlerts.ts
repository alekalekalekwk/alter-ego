import { useEffect, useRef, useState } from "react";
import type { Snapshot } from "../../shared.ts";

/** Semua yang lagi nunggu user: kunci unik ke kalimat notifikasinya. */
function waiting(s: Snapshot): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of s.tasks) {
    if (t.state === "brief_ready") out.set(`${t.id}:brief:${t.updatedAt}`, `Brief siap dicek: ${t.title}`);
    if (t.state === "result_ready") out.set(`${t.id}:hasil:${t.updatedAt}`, `Hasil siap dicek: ${t.title}`);
    if (t.state === "failed") out.set(`${t.id}:gagal:${t.updatedAt}`, `Task gagal: ${t.title}`);
  }
  for (const a of s.approvals) {
    out.set(a.id, `${a.lane === "claude" ? "Claude" : "ChatGPT"} minta izin: ${s.tasks.find((t) => t.id === a.taskId)?.title ?? ""}`);
  }
  return out;
}

/** Jumlah giliran user di judul tab, dan notifikasi macOS kalau app-nya lagi nggak dilihat. */
export function useAlerts(snapshot: Snapshot | null) {
  const supported = "Notification" in window;
  const [permission, setPermission] = useState(supported ? Notification.permission : "denied");
  const known = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!snapshot) return;
    const now = waiting(snapshot);
    document.title = now.size ? `(${now.size}) Duo Studio` : "Duo Studio";
    // Yang udah nunggu sejak halaman dibuka nggak perlu dikabarin lagi.
    if (known.current && permission === "granted" && !document.hasFocus()) {
      for (const [key, text] of now) {
        if (known.current.has(key)) continue;
        const n = new Notification("Duo Studio", { body: text });
        n.onclick = () => window.focus();
      }
    }
    known.current = new Set(now.keys());
  }, [snapshot, permission]);

  return { canAsk: supported && permission === "default", ask: () => void Notification.requestPermission().then(setPermission) };
}
