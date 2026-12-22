import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { COORDINATOR } from "../../shared.ts";
import { Icon } from "./icons.tsx";
import { post, upload } from "./useStudio.ts";
import { useApp } from "./ui.tsx";

const MAX = 6;
interface Draft {
  text: string;
  images: string[];
}
/** Draf per obrolan, supaya nggak hilang waktu pindah topik. */
const drafts = new Map<string, Draft>();

export function quote(threadId: string, text: string) {
  const old = drafts.get(threadId) ?? { text: "", images: [] };
  const lines = text.trim().slice(0, 600).split("\n").map((l) => `> ${l}`).join("\n");
  drafts.set(threadId, { ...old, text: `${lines}\n\n${old.text}` });
  dispatchEvent(new CustomEvent("duo-draft", { detail: threadId }));
}

export function Composer({ threadId, focus = false }: { threadId: string | null; focus?: boolean }) {
  const { s, act, open } = useApp();
  const key = threadId ?? "";
  const [draft, setState] = useState<Draft>(() => drafts.get(key) ?? { text: "", images: [] });
  const [to, setTo] = useState("auto");
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const setDraft = (fn: (d: Draft) => Draft) => setState((d) => {
    const next = fn(d);
    drafts.set(key, next);
    return next;
  });

  useEffect(() => {
    const pull = (e: Event) => {
      if ((e as CustomEvent).detail !== key) return;
      setState(drafts.get(key)!);
      box.current?.focus();
    };
    addEventListener("duo-draft", pull);
    return () => removeEventListener("duo-draft", pull);
  }, [key]);
  useEffect(() => {
    const el = box.current!;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, innerHeight * 0.32)}px`;
  }, [draft.text]);

  const add = async (files: File[]) => {
    const pics = files.filter((f) => f.type.startsWith("image/")).slice(0, MAX - draft.images.length);
    if (!pics.length) return;
    setBusy(true);
    await act(async () => {
      const names = await Promise.all(pics.map(upload));
      setDraft((d) => ({ ...d, images: [...d.images, ...names] }));
    });
    setBusy(false);
  };
  const here = s.chat?.threadId === threadId && threadId !== null;
  const ready = !busy && !s.chat && (draft.text.trim() || draft.images.length > 0);
  const send = async () => {
    if (!ready) return;
    setBusy(true);
    await act(async () => {
      const out = await post<{ threadId: string }>("chat/send", { threadId, to, ...draft });
      drafts.delete(key);
      setState({ text: "", images: [] });
      setTo("auto");
      if (!threadId) open(out.threadId);
    });
    setBusy(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  const word = /(?:^|\s)@([\p{L}\d-]*)$/u.exec(draft.text)?.[1]?.toLowerCase();
  const matches = word === undefined ? [] : s.roles.filter((r) => r.via && (r.id.startsWith(word) || r.name.toLowerCase().includes(word)));
  const director = s.roles.find((r) => r.id === COORDINATOR)!;

  return (
    <div className={`composer ${over ? "over" : ""}`}
      onDragOver={(e: DragEvent) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e: DragEvent) => { e.preventDefault(); setOver(false); void add([...e.dataTransfer.files]); }}>
      {matches.length > 0 && (
        <div className="mentions" role="group" aria-label="Sebut peran">
          {matches.map((r) => (
            <button key={r.id} type="button" onClick={() => {
              setDraft((d) => ({ ...d, text: d.text.replace(/@[\p{L}\d-]*$/u, `@${r.id} `) }));
              box.current?.focus();
            }}><strong>{r.name}</strong> {r.title}</button>
          ))}
        </div>
      )}
      {draft.images.length > 0 && (
        <div className="thumbs">
          {draft.images.map((name) => (
            <span key={name}>
              <img src={`/images/${name}`} alt="Gambar yang dilampirin" />
              <button type="button" aria-label="Copot gambar" onClick={() => setDraft((d) => ({ ...d, images: d.images.filter((i) => i !== name) }))}><Icon name="close" /></button>
            </span>
          ))}
        </div>
      )}
      <textarea ref={box} rows={2} autoFocus={focus} aria-label="Pesan" value={draft.text} placeholder={`Cerita ke ${director.name}, tempel gambar, atau sebut @peran`}
        onChange={(e) => setDraft((d) => ({ ...d, text: e.target.value }))} onKeyDown={onKeyDown}
        onPaste={(e: ClipboardEvent) => {
          if (!e.clipboardData.files.length) return;
          e.preventDefault();
          void add([...e.clipboardData.files]);
        }} />
      <div className="tools">
        <label className="iconbtn" title="Lampirkan gambar">
          <input type="file" accept="image/*" multiple aria-label="Lampirkan gambar" onChange={(e) => { void add([...(e.target.files ?? [])]); e.target.value = ""; }} />
          <Icon name="clip" />
        </label>
        <select aria-label="Penerima" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="auto">Auto</option>
          {s.roles.map((r) => <option key={r.id} value={r.id} disabled={!r.via}>{r.name}{r.via ? "" : " (belum terhubung)"}</option>)}
        </select>
        {here ? (
          <button type="button" className="send" aria-label="Hentikan jawaban" onClick={() => act(() => post("chat/stop"))}><Icon name="stop" /></button>
        ) : (
          <button type="button" className="send primary" aria-label="Kirim" title={s.chat ? "Nunggu jawaban di obrolan lain" : "Kirim"} disabled={!ready} onClick={() => void send()}><Icon name="up" /></button>
        )}
      </div>
    </div>
  );
}
