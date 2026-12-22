import { type ClipboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { MAX_IMAGES } from "../../shared.ts";
import { attach, carries, drop, fetchLink, read, update, useDraft } from "./drafts.ts";
import { Icon } from "./icons.tsx";
import { Shown } from "./Lightbox.tsx";

const ACCEPT = "image/png,image/jpeg,image/webp,image/heic,image/heif,.heic,.heif";

export function Picker({ k, className, children }: { k: string; className: string; children: ReactNode }) {
  return (
    <label className={className} title="Lampirkan gambar">
      <input type="file" accept={ACCEPT} multiple aria-label="Lampirkan gambar" onChange={(e) => { attach(k, [...(e.target.files ?? [])].map((file) => ({ file }))); e.target.value = ""; }} />
      {children}
    </label>
  );
}

/** Gambar di draf ini, urut sesuai dilampirin. */
export function Thumbs({ k }: { k: string }) {
  const { pics, note } = useDraft(k);
  if (!pics.length && !note) return null;
  let n = 0;
  return (
    <div className="thumbs" role="group" aria-label="Gambar yang dilampirin">
      {pics.map((p) => {
        const label = p.state === "error" ? p.label : `Gambar ${++n}`;
        return (
          <span key={p.id} className={`thumb ${p.state}`}>
            {p.state === "ready" ? <Shown shot={{ src: `/images/${p.name}`, name: label, alt: label }} />
              : p.state === "loading" ? <span className="blank" role="status" aria-label={`${label} lagi diproses`} />
              : <span className="say" role={p.state === "error" ? "alert" : undefined}><b title={p.label}>{p.label}</b>{p.state === "error" ? p.error : <>Ambil gambar dari situs ini?<button type="button" className="link" onClick={() => fetchLink(k, p)}>Ambil</button></>}</span>}
            <button type="button" className="off" aria-label={`Copot ${label}`} onClick={() => drop(k, p.id)}><Icon name="close" /></button>
          </span>
        );
      })}
      {n > 0 && n < MAX_IMAGES && <Picker k={k} className="thumb more"><Icon name="plus" /></Picker>}
      {note && <small role="alert">{note}</small>}
    </div>
  );
}

/** Tempel gambar. Teks biasa tetap ditempel sebagai teks. */
export const pasteInto = (k: string) => (e: ClipboardEvent | globalThis.ClipboardEvent) => {
  const dt = e.clipboardData;
  const files = [...(dt?.files ?? [])];
  const text = dt?.getData("text/plain") ?? "";
  // Nyalin file dari Finder ikut bawa namanya sebagai teks. Nyalin tabel ikut bawa gambar, padahal yang dimau teksnya.
  if (!files.length || (text && !files.some((f) => text.includes(f.name)))) return;
  e.preventDefault();
  attach(k, files.map((file) => ({ file })));
};

/** Bikin area di sekitarnya bisa dijatuhin gambar. Taruh di dalam elemen yang punya data-drop. */
export function DropZone({ k, onDrop }: { k: string; onDrop?: () => void }) {
  const mark = useRef<HTMLSpanElement>(null);
  const [over, setOver] = useState(false);
  const after = useRef(onDrop);
  after.current = onDrop;
  useEffect(() => {
    const zone = mark.current!.closest<HTMLElement>("[data-drop]")!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = () => (clearTimeout(timer), setOver(false));
    // Dialog yang kebuka di atasnya punya area sendiri.
    const mine = (e: DragEvent) => carries(e.dataTransfer) && (e.target as Element).closest?.("[data-drop], dialog") === zone;
    const move = (e: DragEvent) => {
      if (!mine(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      setOver(true);
      clearTimeout(timer);
      timer = setTimeout(off, 900);
    };
    const leave = (e: DragEvent) => !zone.contains(e.relatedTarget as Node | null) && off();
    const land = (e: DragEvent) => {
      if (!mine(e)) return;
      e.preventDefault();
      off();
      const { items, text } = read(e.dataTransfer!);
      attach(k, items);
      if (!items.length && text) update(k, (d) => ({ ...d, text: d.text ? `${d.text.trimEnd()} ${text}` : text }));
      if (items.length || text) after.current?.();
    };
    const paste = (e: globalThis.ClipboardEvent) => {
      const el = document.activeElement;
      if (e.defaultPrevented || el?.matches("input, textarea, select") || (document.querySelector("dialog[open]") && !zone.matches("dialog"))) return;
      pasteInto(k)(e);
      if (e.defaultPrevented) after.current?.();
    };
    zone.addEventListener("dragenter", move);
    zone.addEventListener("dragover", move);
    zone.addEventListener("dragleave", leave);
    zone.addEventListener("drop", land);
    addEventListener("paste", paste);
    return () => {
      off();
      zone.removeEventListener("dragenter", move);
      zone.removeEventListener("dragover", move);
      zone.removeEventListener("dragleave", leave);
      zone.removeEventListener("drop", land);
      removeEventListener("paste", paste);
    };
  }, [k]);
  return <span ref={mark} className="dropmark">{over && <span className="dropover" role="status"><Icon name="image" />Lepas gambar untuk dilampirkan</span>}</span>;
}

/** Kotak tulis dengan lampiran, buat revisi, minta bukti, dan task lanjutan. */
export function NoteBox({ k, label, placeholder, rows = 5 }: { k: string; label: string; placeholder: string; rows?: number }) {
  const d = useDraft(k);
  return (
    <div className="attachbox">
      <DropZone k={k} />
      <Thumbs k={k} />
      <textarea rows={rows} aria-label={label} value={d.text} placeholder={placeholder} onPaste={pasteInto(k)} onChange={(e) => { const text = e.target.value; update(k, (o) => ({ ...o, text })); }} />
      <Picker k={k} className="iconbtn"><Icon name="clip" /></Picker>
    </div>
  );
}
