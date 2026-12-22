import { useSyncExternalStore } from "react";
import { MAX_IMAGES } from "../../shared.ts";
import { load } from "./useStudio.ts";

/** Satu gambar di draf. Yang gagal tetap kelihatan dengan alasannya, jadi nggak ada yang hilang diam-diam. */
export interface Pic {
  id: string;
  label: string;
  state: "loading" | "ready" | "error" | "link";
  name?: string;
  error?: string;
  url?: string;
}
export interface Draft {
  text: string;
  pics: Pic[];
  /** Kabar buat semua gambar, misalnya kebanyakan. */
  note?: string;
}
export type Incoming = { file: File } | { url: string } | { label: string; problem: string };

const EMPTY: Draft = { text: "", pics: [] };
/** Draf per obrolan, revisi, dan task. Disimpan di server, karena alamat app ganti tiap dibuka. */
const drafts = new Map<string, Draft>();
const watchers = new Map<string, Set<() => void>>();
const unsaved = new Map<string, ReturnType<typeof setTimeout>>();

export const peek = (key: string): Draft => drafts.get(key) ?? EMPTY;
export const ready = (d: Draft) => d.pics.flatMap((p) => (p.state === "ready" ? p.name! : []));

export const loadDrafts = () => load<Record<string, { text: string; images: string[] }>>("drafts").then((all) => {
  for (const [id, d] of Object.entries(all)) if (!drafts.has(id)) drafts.set(id, { text: d.text, pics: d.images.map((name, i) => ({ id: name, name, label: `Gambar ${i + 1}`, state: "ready" })) });
}, () => {});

export function flush(key: string) {
  clearTimeout(unsaved.get(key));
  if (!unsaved.delete(key)) return;
  const d = peek(key);
  // keepalive: tetap kekirim walau jendelanya lagi ditutup.
  void fetch("/api/drafts", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: key, text: d.text.slice(0, 20_000), images: ready(d) }) }).catch(() => {});
}
addEventListener("pagehide", () => [...unsaved.keys()].forEach(flush));

/** Selalu dihitung dari draf terbaru, jadi gambar yang baru kelar nggak pernah nimpa teks yang lagi diketik. */
export function update(key: string, fn: (d: Draft) => Draft) {
  const next = fn(peek(key));
  next.text || next.pics.length || next.note ? drafts.set(key, next) : drafts.delete(key);
  clearTimeout(unsaved.get(key));
  unsaved.set(key, setTimeout(() => flush(key), 400));
  for (const fn of watchers.get(key) ?? []) fn();
}
export function clear(key: string) {
  update(key, () => EMPTY);
  flush(key);
}
export function useDraft(key: string): Draft {
  return useSyncExternalStore((fn) => {
    const all = watchers.get(key) ?? watchers.set(key, new Set()).get(key)!;
    all.add(fn);
    return () => void all.delete(fn);
  }, () => peek(key));
}

const MB = 1024 * 1024;
const MAX_SIDE = 2048;
function sniff(b: Uint8Array): "png" | "jpg" | "webp" | "heic" | null {
  const text = String.fromCharCode(...b);
  if (text.startsWith("\x89PNG\r\n")) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "webp";
  return text.slice(4, 8) === "ftyp" && /^(hei[cxms]|hev[cxms]|mif1|msf1)$/.test(text.slice(8, 12)) ? "heic" : null;
}
const fail = async (res: Response) => {
  if (res.ok) return res;
  throw new Error((await res.json().catch(() => null))?.error ?? "Gambarnya gagal diproses.");
};

/** Cek isinya, bukan cuma namanya, lalu simpan salinannya di app. Metadata foto, termasuk lokasi, ikut kebuang. */
async function store(file: Blob): Promise<string> {
  if (!file.size) throw new Error("Filenya kosong. Kalau masih di iCloud, buka dulu di Finder.");
  if (file.size > 40 * MB) throw new Error("Kegedean, maksimal 40 MB.");
  const head = await file.slice(0, 16).arrayBuffer().catch(() => {
    throw new Error("Filenya nggak bisa dibaca.");
  });
  const kind = sniff(new Uint8Array(head));
  if (!kind) throw new Error("Formatnya nggak didukung. Pakai PNG, JPG, WebP, atau HEIC.");
  const source = kind === "heic" ? await fetch("/api/images/heic", { method: "POST", headers: { "content-type": "image/heic" }, body: file }).then(fail).then((r) => r.blob()) : file;
  const bitmap = await createImageBitmap(source).catch(() => {
    throw new Error("Filenya rusak, jadi gambarnya nggak kebaca.");
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const g = canvas.getContext("2d")!;
  const draw = (type: string) => new Promise<Blob | null>((done) => {
    if (type === "image/jpeg") g.fillStyle = "#fff", g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(done, type, 0.92);
  });
  // PNG tetap PNG, supaya teks di screenshot tetap tajam. Yang kegedean baru jadi JPG.
  let blob = kind === "png" ? await draw("image/png") : null;
  if (!blob || blob.size > 8 * MB) blob = await draw("image/jpeg");
  bitmap.close();
  if (!blob) throw new Error("Gambarnya gagal diproses.");
  return fetch("/api/images", { method: "POST", headers: { "content-type": blob.type }, body: blob }).then(fail).then((r) => r.json()).then((o) => o.name);
}

const patch = (key: string, id: string, p: Partial<Pic>) => update(key, (d) => ({ ...d, pics: d.pics.map((x) => (x.id === id ? { ...x, ...p } : x)) }));
const run = (key: string, id: string, job: () => Promise<Blob>) =>
  job().then(store).then((name) => patch(key, id, { state: "ready", name, error: undefined }), (e) => patch(key, id, { state: "error", error: e instanceof Error ? e.message : String(e) }));

/** Tempatnya langsung dipesan sesuai urutan, jadi gambar yang selesai duluan nggak nyelip ke depan. */
export function attach(key: string, incoming: Incoming[]) {
  if (!incoming.length) return;
  const room = MAX_IMAGES - peek(key).pics.filter((p) => p.state !== "error").length;
  const take = incoming.slice(0, Math.max(0, room));
  const added = take.map((x): Pic & { from: Incoming } => {
    const id = crypto.randomUUID();
    if ("file" in x) return { id, label: x.file.name || "Gambar", state: "loading", from: x };
    if ("url" in x) return { id, label: new URL(x.url).hostname, state: "link", url: x.url, from: x };
    return { id, label: x.label, state: "error", error: x.problem, from: x };
  });
  const over = incoming.length - take.length;
  update(key, (d) => ({ ...d, pics: [...d.pics, ...added.map(({ from: _, ...p }) => p)], note: over ? `${over} gambar nggak masuk. Maksimal ${MAX_IMAGES} sekali kirim.` : undefined }));
  for (const p of added) if ("file" in p.from) void run(key, p.id, async () => (p.from as { file: File }).file);
}
/** Alamat web baru diambil setelah owner klik, satu gambar ini aja. */
export function fetchLink(key: string, p: Pic) {
  patch(key, p.id, { state: "loading" });
  void run(key, p.id, () => fetch("/api/images/url", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: p.url }) }).then(fail).then((r) => r.blob()));
}
export const drop = (key: string, id: string) => update(key, (d) => ({ ...d, note: undefined, pics: d.pics.filter((p) => p.id !== id) }));

/** Gambar dari halaman app sendiri nggak dianggap lampiran baru. */
let own = false;
addEventListener("dragstart", () => (own = true), true);
addEventListener("dragend", () => (own = false), true);
export const carries = (dt: DataTransfer | null) => !!dt && !own && (dt.types.includes("Files") || dt.types.includes("text/uri-list"));

const IMAGE = /\.(png|jpe?g|webp|heic|heif)(?:$|[?#])/i;
/** Isi yang dilepas atau ditempel. Harus dibaca langsung, soalnya datanya hilang begitu event-nya selesai. */
export function read(dt: DataTransfer): { items: Incoming[]; text: string } {
  const items: Incoming[] = [];
  for (const i of dt.items) {
    if (i.kind !== "file") continue;
    const entry = i.webkitGetAsEntry?.();
    const file = i.getAsFile();
    if (entry?.isDirectory) items.push({ label: entry.name, problem: "Itu folder. Buka dulu, terus seret gambarnya." });
    else if (file) items.push({ file });
  }
  if (items.length) return { items, text: "" };
  const html = dt.getData("text/html");
  const link = dt.getData("text/uri-list").split(/\r?\n/).find((l) => l && !l.startsWith("#")) ?? "";
  // DOMParser cuma ngebaca teksnya. Gambarnya nggak dimuat dari sini.
  const src = html ? (new DOMParser().parseFromString(html, "text/html").querySelector("img")?.getAttribute("src") ?? "") : "";
  const at = src || (IMAGE.test(link) ? link : "");
  if (/^data:image\//i.test(at)) {
    const [head = "", body = ""] = at.split(",", 2);
    try {
      const raw = /;base64/i.test(head) ? atob(body) : decodeURIComponent(body);
      return { items: [{ file: new File([Uint8Array.from(raw, (c) => c.charCodeAt(0))], "gambar") }], text: "" };
    } catch {
      return { items: [{ label: "Gambar", problem: "Datanya rusak. Simpan dulu gambarnya, terus seret filenya." }], text: "" };
    }
  }
  if (/^https:\/\//i.test(at)) return { items: [{ url: at }], text: "" };
  if (at) return { items: [{ label: "Gambar", problem: "App itu cuma ngasih alamat yang nggak bisa dibuka. Simpan dulu gambarnya, terus seret filenya." }], text: "" };
  return { items: [], text: link || dt.getData("text/plain") };
}
