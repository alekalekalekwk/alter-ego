import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { COORDINATOR } from "../../shared.ts";
import { pasteInto, Picker, Thumbs } from "./Attach.tsx";
import { clear, peek, ready as readyPics, update, useDraft } from "./drafts.ts";
import { Icon } from "./icons.tsx";
import { post } from "./useStudio.ts";
import { tint, useApp } from "./ui.tsx";

export function quote(threadId: string, text: string) {
  const lines = text.trim().slice(0, 600).split("\n").map((l) => `> ${l}`).join("\n");
  update(threadId, (d) => ({ ...d, text: `${lines}\n\n${d.text}` }));
  dispatchEvent(new CustomEvent("duo-draft", { detail: threadId }));
}

export function Composer({ threadId, focus = false }: { threadId: string | null; focus?: boolean }) {
  const { s, act, open } = useApp();
  const key = threadId ?? "";
  const draft = useDraft(key);
  const [to, setTo] = useState("auto");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const pull = (e: Event) => {
      if ((e as CustomEvent).detail === key) box.current?.focus();
    };
    addEventListener("duo-draft", pull);
    return () => removeEventListener("duo-draft", pull);
  }, [key]);
  useEffect(() => {
    const el = box.current!;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, innerHeight * 0.32)}px`;
  }, [draft.text]);

  const own = s.threads.find((t) => t.id === threadId)?.role;
  const dest = s.roles.find((r) => r.id === own);
  const here = threadId !== null && s.chats.some((c) => c.threadId === threadId);
  const queued = threadId ? (s.waiting[threadId] ?? 0) : 0;
  const loading = draft.pics.some((p) => p.state === "loading");
  const images = readyPics(draft);
  const ready = !busy && !loading && (draft.text.trim() || images.length > 0);
  const send = async () => {
    if (!ready) return;
    setBusy(true);
    await act(async () => {
      const out = await post<{ threadId: string }>("chat/send", { threadId, to, text: draft.text, images });
      // Yang sempat diketik atau dilampirin waktu pesannya lagi dikirim jangan ikut kehapus.
      const sent = new Set(draft.pics.map((p) => p.id));
      const now = peek(key);
      if (now.text === draft.text && now.pics.every((p) => sent.has(p.id))) clear(key);
      else update(key, (d) => ({ text: d.text.startsWith(draft.text) ? d.text.slice(draft.text.length) : d.text, pics: d.pics.filter((p) => !sent.has(p.id)) }));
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
  const matches = word === undefined || own ? [] : s.roles.filter((r) => r.via && (r.id.startsWith(word) || r.name.toLowerCase().includes(word)));
  const director = s.roles.find((r) => r.id === COORDINATOR)!;

  return (
    <div className="composer">
      {matches.length > 0 && (
        <div className="mentions" role="group" aria-label="Sebut peran">
          {matches.map((r) => (
            <button key={r.id} type="button" onClick={() => {
              update(key, (d) => ({ ...d, text: d.text.replace(/@[\p{L}\d-]*$/u, `@${r.id} `) }));
              box.current?.focus();
            }}><strong>{r.name}</strong> {r.title}</button>
          ))}
        </div>
      )}
      <Thumbs k={key} />
      <textarea ref={box} rows={2} autoFocus={focus} aria-label="Pesan" value={draft.text} placeholder={dest ? `Tulis ke ${dest.name}. Tanya progres, kasih catatan, atau tugas baru` : `Cerita ke ${director.name}, tempel gambar, atau sebut @peran`}
        onChange={(e) => { const text = e.target.value; update(key, (d) => ({ ...d, text })); }} onKeyDown={onKeyDown} onPaste={pasteInto(key)} />
      <div className="tools">
        <Picker k={key} className="iconbtn"><Icon name="clip" /></Picker>
        {dest ? <span className="toone" style={tint(dest.color)}><i className="dot" />Ke {dest.name}</span> : <select aria-label="Penerima" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="auto">Auto</option>
          {s.roles.map((r) => <option key={r.id} value={r.id} disabled={!r.via}>{r.name}{r.via ? "" : " (belum terhubung)"}</option>)}
        </select>}
        {here && <small>{queued > 0 ? `${queued} pesan antre` : "Boleh nulis lagi, nanti antre"}</small>}
        {here && !ready ? (
          <button type="button" className="send" aria-label="Hentikan jawaban" onClick={() => act(() => post("chat/stop", { threadId }))}><Icon name="stop" /></button>
        ) : (
          <button type="button" className="send primary" aria-label="Kirim" title={here ? "Antre setelah jawaban ini" : "Kirim"} disabled={!ready} onClick={() => void send()}><Icon name="up" /></button>
        )}
      </div>
    </div>
  );
}
