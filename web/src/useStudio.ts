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
