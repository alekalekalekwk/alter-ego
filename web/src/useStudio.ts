import { useEffect, useState } from "react";
import type { Snapshot, TimelineEvent } from "../../shared.ts";

export async function post<T = unknown>(path: string, data: unknown = {}): Promise<T> {
  const res = await fetch(`/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error);
  return out;
}

/** Kecilin gambar dulu di browser: lebih cepat dikirim, dan metadata lokasi foto ikut kebuang. */
export async function upload(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`${file.name} nggak kebaca sebagai gambar.`);
  });
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.9));
  if (!blob) throw new Error("Gambarnya gagal diproses.");
  const res = await fetch("/api/images", { method: "POST", headers: { "content-type": "image/jpeg" }, body: blob });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error);
  return out.name;
}

/** State dari server, plus timeline buat task yang lagi dibuka. */
export function useStudio(taskId: string | null) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [online, setOnline] = useState(true);

  useEffect(() => {
    const source = new EventSource("/api/stream");
    source.addEventListener("state", (e) => setSnapshot(JSON.parse(e.data)));
    source.onopen = () => setOnline(true);
    source.onerror = () => setOnline(false);
    return () => source.close();
  }, []);

  useEffect(() => {
    setEvents([]);
    if (!taskId || !online) return;
    let live = true;
    const merge = (more: TimelineEvent[]) =>
      live &&
      setEvents((old) => [...new Map([...old, ...more].map((e) => [e.id, e])).values()].sort((a, b) => a.id - b.id));
    const source = new EventSource("/api/stream");
    source.addEventListener("event", (e) => {
      const event: TimelineEvent = JSON.parse(e.data);
      if (event.taskId === taskId) merge([event]);
    });
    // Ambil riwayat setelah stream kebuka, biar nggak ada event yang lolos di tengah.
    source.onopen = () =>
      void fetch(`/api/tasks/${taskId}/events`).then((r) => r.json()).then(merge, () => {});
    return () => {
      live = false;
      source.close();
    };
  }, [taskId, online]);

  return { snapshot, events, online };
}
