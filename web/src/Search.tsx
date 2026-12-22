import { useEffect, useState } from "react";
import type { OldChat } from "../../shared.ts";
import { Dialog, useApp, when } from "./ui.tsx";
import { load, post } from "./useStudio.ts";

interface Hit { threadId: string; title: string; topic: string | null; archived: boolean; snippet: string | null }
export type Source = "duo" | "codex" | "claude";
const TABS: [Source, string][] = [["duo", "Di Duo Studio"], ["codex", "Chat lama Codex"], ["claude", "Chat lama Claude Code"]];

export function Search({ start, onClose }: { start: Source; onClose: () => void }) {
  const { open, act } = useApp();
  const [from, setFrom] = useState(start);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [old, setOld] = useState<OldChat[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (from !== "duo") return;
    let live = true;
    const wait = setTimeout(() => load<Hit[]>(`search?q=${encodeURIComponent(q)}`).then((h) => live && setHits(h), () => {}), q ? 140 : 0);
    return () => {
      live = false;
      clearTimeout(wait);
    };
  }, [q, from]);
  useEffect(() => {
    if (from === "duo") return;
    let live = true;
    setOld(null);
    setFailed(null);
    load<OldChat[]>(`old-chats/${from}`).then((l) => live && setOld(l), (e) => live && setFailed(e.message));
    return () => void (live = false);
  }, [from]);

  const go = (id: string) => {
    open(id);
    onClose();
  };
  const adopt = async (chatId: string) => {
    setBusy(chatId);
    await act(async () => go((await post<{ threadId: string }>("chat/adopt", { from, chatId })).threadId));
    setBusy(null);
  };
  const words = q.toLowerCase();
  const chats = old?.filter((c) => `${c.title} ${c.folder}`.toLowerCase().includes(words));
  return (
    <Dialog title="Cari percakapan" className="search" onClose={onClose}>
      <h2>Buka percakapan</h2>
      <input type="search" ref={(el) => void (el && !el.dataset.on && (el.dataset.on = "1", setTimeout(() => el.focus())))} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Cari" placeholder={from === "duo" ? "Judul, isi pesan, nama aset, atau ID task" : "Judul atau folder"}
        onKeyDown={(e) => e.key === "Enter" && from === "duo" && hits?.[0] && go(hits[0].threadId)} />
      <div className="tabs">{TABS.map(([id, label]) => <button key={id} type="button" aria-pressed={from === id} disabled={!!busy} onClick={() => setFrom(id)}>{label}</button>)}</div>
      {from !== "duo" && <p>Disalin lengkap dengan ingatannya, dan yang asli nggak berubah. Chat panjang makan limit lebih banyak.</p>}
      <ul className="hits">
        {from === "duo" && hits?.map((h) => <li key={h.threadId}><button type="button" onClick={() => go(h.threadId)}><strong>{h.title}</strong><span>{[h.topic, h.archived && "Diarsipkan", h.snippet].filter(Boolean).join(". ")}</span></button></li>)}
        {from === "duo" && hits?.length === 0 && <li className="empty">Nggak ada yang cocok.</li>}
        {from !== "duo" && !old && !failed && <li className="empty">Nyari chat di Mac ini…</li>}
        {failed && <li className="problem">{failed}</li>}
        {from !== "duo" && chats?.map((c) => <li key={c.id}><button type="button" disabled={!!busy} onClick={() => adopt(c.id)}><strong>{busy === c.id ? "Nyalin chat…" : c.title}</strong><span>{when(c.at)}, folder {c.folder.split("/").filter(Boolean).at(-1) ?? "nggak ada"}</span></button></li>)}
        {from !== "duo" && chats?.length === 0 && <li className="empty">Nggak ada chat yang cocok.</li>}
      </ul>
    </Dialog>
  );
}
