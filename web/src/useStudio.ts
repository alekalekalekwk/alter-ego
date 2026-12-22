import { useEffect, useRef, useState } from "react";
import type { Snapshot, TimelineEvent } from "../../shared.ts";

async function read<T>(res: Response): Promise<T> {
  const out = await res.json();
  if (!res.ok) throw new Error(out.error);
  return out;
}

export const post = <T = unknown>(path: string, data: unknown = {}): Promise<T> =>
  fetch(`/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) }).then(read<T>);

export const load = <T,>(path: string): Promise<T> => fetch(`/api/${path}`).then(read<T>);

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
  return fetch("/api/images", { method: "POST", headers: { "content-type": "image/jpeg" }, body: blob }).then(read<{ name: string }>).then((o) => o.name);
}

/** Jawaban yang lagi ditulis, per obrolan. */
export interface Partial { threadId: string; lane: string; text: string }
const writers = new Set<(p: Partial) => void>();
export function usePartial(threadId: string, active: boolean) {
  const [text, setText] = useState("");
  useEffect(() => {
    setText("");
    if (!active) return;
    const fn = (p: Partial) => p.threadId === threadId && setText(p.text);
    writers.add(fn);
    return () => void writers.delete(fn);
  }, [threadId, active]);
  return text;
}

type Listener = (e: TimelineEvent) => void;
const listeners = new Set<Listener>();

/** Satu sambungan ke server buat seluruh halaman. */
export function useStudio() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const source = new EventSource("/api/stream");
    source.addEventListener("state", (e) => setSnapshot(JSON.parse(e.data)));
    source.addEventListener("event", (e) => {
      const event = JSON.parse(e.data);
      for (const fn of listeners) fn(event);
    });
    source.addEventListener("partial", (e) => {
      const p = JSON.parse(e.data);
      for (const fn of writers) fn(p);
    });
    source.onopen = () => setOnline(true);
    source.onerror = () => setOnline(false);
    return () => source.close();
  }, []);
  return { snapshot, online };
}

export const onEvent = (fn: Listener) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
/** Ambil riwayat sebelum pesan ini. Balikin berapa yang kebaca. */
export async function older(threadId: string, before: number) {
  const more = await load<TimelineEvent[]>(`threads/${threadId}/events?before=${before}`);
  for (const e of more) for (const fn of listeners) fn(e);
  return more.length;
}

/** Isi satu obrolan atau task. Kosong (null) selama belum kebaca. */
export function useEvents(kind: "threads" | "tasks", id: string | null, online = true, role?: string) {
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (shown.current !== id) setEvents(null);
    shown.current = id;
    if (!id || !online) return;
    let live = true;
    const merge = (more: TimelineEvent[]) =>
      live && setEvents((old) => [...new Map([...(old ?? []), ...more].map((e) => [e.id, e])).values()].sort((a, b) => a.id - b.id));
    // Dengerin dulu baru ambil riwayat, biar nggak ada yang lolos di tengah.
    const listen: Listener = (e) => (e.taskId === id || (role && e.meta?.room === role)) && merge([e]);
    listeners.add(listen);
    load<TimelineEvent[]>(`${kind}/${id}/events`).then(merge, () => merge([]));
    return () => {
      live = false;
      listeners.delete(listen);
    };
  }, [kind, id, online, role]);
  return events;
}
