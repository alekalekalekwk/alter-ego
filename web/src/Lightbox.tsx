import { type MouseEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.tsx";
import { type Item, useApp } from "./ui.tsx";
import { post } from "./useStudio.ts";

export interface Shot {
  src: string;
  name: string;
  alt?: string;
  note?: string;
  /** Cara nunjukin file aslinya di Finder. Kosong kalau nggak ada file lokalnya. */
  reveal?: { path: string; data: unknown };
}

const shots = new WeakMap<Element, Shot>();

/** Gambar yang bisa diklik. Tetangganya dicari dari halaman, jadi urutannya selalu sama dengan yang kelihatan. */
export function Shown({ shot }: { shot: Shot }) {
  const { view, menu } = useApp();
  const ref = useRef<HTMLImageElement>(null);
  const [broken, setBroken] = useState(false);
  useEffect(() => void shots.set(ref.current!, shot));
  const show = () => {
    const all = [...(ref.current!.closest("article, .composer, .attachbox, .need") ?? document).querySelectorAll("img[data-shot]")];
    view(all.map((el) => shots.get(el)!), all.indexOf(ref.current!));
  };
  const context = (e: MouseEvent) => {
    e.preventDefault();
    menu(imageMenu(shot), e.clientX, e.clientY, true);
  };
  return (
    <button type="button" className={`pic ${broken ? "broken" : ""}`} aria-label={`Perbesar ${shot.alt ?? shot.name}`} onClick={show} onContextMenu={context}>
      <img ref={ref} data-shot src={shot.src} alt={shot.alt ?? shot.name} onError={() => setBroken(true)} />
    </button>
  );
}

export async function copyImage(src: string) {
  const png = fetch(src).then((r) => r.blob()).then(async (blob) => {
    if (blob.type === "image/png") return blob;
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
    return canvas.convertToBlob({ type: "image/png" });
  });
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

export function saveImage(shot: Shot) {
  const a = document.createElement("a");
  a.href = shot.src;
  a.download = shot.name;
  a.click();
}

export const imageMenu = (shot: Shot): Item[] => [
  { label: "Salin gambar", run: () => copyImage(shot.src) },
  { label: "Simpan sebagai…", run: async () => saveImage(shot) },
  ...(shot.reveal ? [{ label: "Tampilkan di Finder", run: () => post(`reveal/${shot.reveal!.path}`, shot.reveal!.data) }] : []),
];

const START = { z: 1, x: 0, y: 0 };
const WIDE = 760;

export function Lightbox({ items, start, onClose }: { items: Shot[]; start: number; onClose: () => void }) {
  const { menu } = useApp();
  const ref = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(start);
  const [pair, setPair] = useState(false);
  const [v, setV] = useState(START);
  const [said, setSaid] = useState("");
  const drag = useRef<{ x: number; y: number } | null>(null);
  const shot = items[at]!;
  const both = pair && items.length > 1;
  const first = both ? Math.min(at, items.length - 2) : at;
  const panes = both ? [items[first]!, items[first + 1]!] : [shot];

  useEffect(() => ref.current?.showModal(), []);
  const go = (n: number) => {
    setAt((first + n + items.length) % items.length);
    setV(START);
    setSaid("");
  };
  /** Zoom ke titik tertentu, dihitung dari tengah gambar. Dua gambar yang dibandingin selalu ikut barengan. */
  const zoom = (by: number, cx = 0, cy = 0) => setV((o) => {
    const z = Math.min(8, Math.max(1, o.z * by));
    return fit({ z, x: cx - ((cx - o.x) * z) / o.z, y: cy - ((cy - o.y) * z) / o.z });
  });
  const fit = (n: typeof START) => {
    const pane = stage.current!.firstElementChild!;
    const mx = (pane.clientWidth * (n.z - 1)) / 2;
    const my = (pane.clientHeight * (n.z - 1)) / 2;
    return { z: n.z, x: Math.max(-mx, Math.min(mx, n.x)), y: Math.max(-my, Math.min(my, n.y)) };
  };
  const point = (e: { clientX: number; clientY: number; target: EventTarget | null }) => {
    const pane = ((e.target as Element).closest(".pane") ?? stage.current!.firstElementChild!).getBoundingClientRect();
    return [e.clientX - pane.left - pane.width / 2, e.clientY - pane.top - pane.height / 2] as const;
  };
  const tools = useRef({ zoom, fit, point });
  tools.current = { zoom, fit, point };
  // React masang wheel sebagai passive, jadi halaman ikut ke-zoom kalau nggak dipasang sendiri.
  useEffect(() => {
    const el = stage.current!;
    const fn = (e: WheelEvent) => {
      e.preventDefault();
      const t = tools.current;
      if (e.ctrlKey || e.metaKey) t.zoom(Math.exp(-e.deltaY / 100), ...t.point(e));
      else setV((o) => t.fit({ ...o, x: o.x - e.deltaX, y: o.y - e.deltaY }));
    };
    el.addEventListener("wheel", fn, { passive: false });
    return () => el.removeEventListener("wheel", fn);
  }, []);
  const run = async (item: Item) => {
    try {
      await item.run();
      setSaid(item.label.startsWith("Salin") ? "Gambar disalin." : "");
    } catch (e) {
      setSaid(e instanceof Error ? e.message : String(e));
    }
  };
  const onMove = (e: PointerEvent) => {
    if (!drag.current) return;
    const { x, y } = drag.current;
    drag.current = { x: e.clientX, y: e.clientY };
    setV((o) => fit({ ...o, x: o.x + e.clientX - x, y: o.y + e.clientY - y }));
  };

  return (
    <dialog ref={ref} className="light" aria-label={`Gambar ${shot.name}`} onClose={onClose} onKeyDown={(e) => {
      if (e.metaKey || e.altKey) return;
      if (e.key === "ArrowRight" && items.length > 1) go(1);
      else if (e.key === "ArrowLeft" && items.length > 1) go(-1);
      else if (e.key === "+" || e.key === "=") zoom(1.4);
      else if (e.key === "-") zoom(1 / 1.4);
      else if (e.key === "0") setV(START);
      else return;
      e.preventDefault();
    }}>
      <header>
        <p><b>{panes.map((p) => p.name).join(" dan ")}</b><span>{said || shot.note || (items.length > 1 && `${both ? `${first + 1} dan ${first + 2}` : at + 1} dari ${items.length}`)}</span></p>
        {items.length > 1 && innerWidth >= WIDE && <button type="button" aria-pressed={both} onClick={() => { setPair(!pair); setV(START); }}>Bandingkan</button>}
        {!both && imageMenu(shot).map((i) => <button key={i.label} type="button" onClick={() => void run(i)}>{i.label}</button>)}
        <button type="button" className="iconbtn" aria-label="Tutup" autoFocus onClick={() => ref.current?.close()}><Icon name="close" /></button>
      </header>
      <div ref={stage} className={`stage ${v.z > 1 ? "zoomed" : ""}`} onDoubleClick={(e) => (v.z > 1 ? setV(START) : zoom(2.5, ...point(e)))}
        onPointerDown={(e) => { if (e.button || v.z === 1) return; drag.current = { x: e.clientX, y: e.clientY }; e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={onMove} onPointerUp={() => (drag.current = null)} onPointerCancel={() => (drag.current = null)}>
        {panes.map((p, i) => (
          <div key={i} className="pane" onContextMenu={(e) => {
            if (!window.duo) return;
            e.preventDefault();
            menu(imageMenu(p), e.clientX, e.clientY, true);
          }}>
            <img src={p.src} alt={p.alt ?? p.name} draggable={false} style={{ transform: `translate(${v.x}px, ${v.y}px) scale(${v.z})` }} />
          </div>
        ))}
      </div>
      <footer>
        {items.length > 1 && <button type="button" className="iconbtn" aria-label="Gambar sebelumnya" onClick={() => go(-1)}><Icon name="left" /></button>}
        <button type="button" className="iconbtn" aria-label="Perkecil" disabled={v.z === 1} onClick={() => zoom(1 / 1.4)}><Icon name="na" /></button>
        <button type="button" aria-label="Balik ke ukuran pas" onClick={() => setV(START)}>{Math.round(v.z * 100)}%</button>
        <button type="button" className="iconbtn" aria-label="Perbesar" disabled={v.z === 8} onClick={() => zoom(1.4)}><Icon name="plus" /></button>
        {items.length > 1 && <button type="button" className="iconbtn" aria-label="Gambar berikutnya" onClick={() => go(1)}><Icon name="chevron" /></button>}
      </footer>
    </dialog>
  );
}
