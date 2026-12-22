import { type MouseEvent, useEffect, useRef, useState } from "react";
import { RUNNING, type Snapshot, type Thread as Topic, WAITING } from "../../shared.ts";
import { Icon } from "./icons.tsx";
import { type Act, Dialog, type Item, useApp } from "./ui.tsx";
import { post } from "./useStudio.ts";

export type Edit = { kind: "rename" | "move" | "delete"; id: string };

const DAY = 86_400_000;
/** Kelompok tanggal buat obrolan yang nggak punya topik. */
export function byDate(threads: Topic[], now = new Date()): [string, Topic[]][] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const name = (at: number) => (at >= today ? "Hari ini" : at >= today - DAY ? "Kemarin" : at >= today - 7 * DAY ? "7 hari terakhir" : "Lebih lama");
  const out = new Map<string, Topic[]>();
  for (const t of threads) out.set(name(t.updatedAt), [...(out.get(name(t.updatedAt)) ?? []), t]);
  return [...out];
}

export function useThreadMenu(edit: (e: Edit) => void) {
  const { s, notice, act } = useApp();
  const patch = (id: string, p: object) => act(() => post(`threads/${id}`, p));
  return (t: Topic): Item[] => [
    { label: "Ganti nama", run: async () => edit({ kind: "rename", id: t.id }) },
    { label: t.pinned ? "Lepas sematan" : "Sematkan", run: () => post(`threads/${t.id}`, { pinned: !t.pinned }) },
    ...(t.id === s.main ? [] : [{ label: "Jadikan chat utama ChatGPT", run: async () => (await post(`threads/${t.id}/main`), notice(`"${t.title}" sekarang jadi chat utama.`)) }]),
    { label: "Pindah ke topik", run: async () => edit({ kind: "move", id: t.id }) },
    { label: t.archived ? "Pulihkan dari arsip" : "Arsipkan", run: async () => {
      await post(`threads/${t.id}`, { archived: !t.archived });
      if (!t.archived) notice(`"${t.title}" diarsipkan.`, () => patch(t.id, { archived: false }));
    } },
    { label: "Hapus obrolan", danger: true, run: async () => edit({ kind: "delete", id: t.id }) },
  ];
}

export function Topics({ selected, edit }: { selected: string | null; edit: (e: Edit) => void }) {
  const { s, open, menu } = useApp();
  const items = useThreadMenu(edit);
  const shown = s.threads.filter((t) => !t.archived && !t.role);
  const row = (t: Topic) => {
    const tasks = s.tasks.filter((x) => x.threadId === t.id);
    const wait = tasks.some((x) => WAITING.includes(x.state)) || s.actions.some((a) => a.threadId === t.id);
    const run = s.chats.some((c) => c.threadId === t.id) || tasks.some((x) => RUNNING.includes(x.state));
    const more = (e: MouseEvent<HTMLButtonElement>) => {
      const b = e.currentTarget.getBoundingClientRect();
      menu(items(t), b.left, b.bottom + 4);
    };
    return (
      <li key={t.id} onContextMenu={(e) => { e.preventDefault(); menu(items(t), e.clientX, e.clientY, true); }}>
        <button type="button" title={t.title} aria-current={t.id === selected || undefined} onClick={() => open(t.id)}>
          <span>{t.title}</span>{wait ? <i className="dot wait" aria-label="Butuh keputusan" /> : run ? <i className="dot run" aria-label="Lagi jalan" /> : s.unread[t.id] ? <em>{s.unread[t.id]}</em> : null}
        </button>
        <button type="button" className="more" aria-label={`Menu ${t.title}`} aria-haspopup="menu" onClick={more}><Icon name="dots" /></button>
      </li>
    );
  };
  const pinned = shown.filter((t) => t.pinned);
  const rest = shown.filter((t) => !t.pinned);
  const topics = [...new Set(rest.flatMap((t) => t.topic ?? []))];
  return (
    <div className="topics">
      {pinned.length > 0 && <><h2>Disematkan</h2><ul>{pinned.map(row)}</ul></>}
      {topics.length > 0 && <h2>{s.project}</h2>}
      {topics.map((topic) => (
        <details key={topic} open><summary><Icon name="folder" />{topic}</summary><ul>{rest.filter((t) => t.topic === topic).map(row)}</ul></details>
      ))}
      {byDate(rest.filter((t) => !t.topic)).map(([name, list]) => <div key={name}><h2>{name}</h2><ul>{list.map(row)}</ul></div>)}
      {!shown.length && <p className="empty">Belum ada obrolan.</p>}
    </div>
  );
}

const busyIn = (s: Snapshot, id: string) => [
  ...(s.chats.some((c) => c.threadId === id) ? ["AI masih ngejawab di obrolan ini. Jawabannya tetap diselesaiin."] : []),
  ...s.tasks.filter((t) => t.threadId === id && RUNNING.includes(t.state)).map((t) => `Task "${t.title}" masih jalan dan nggak ikut berhenti. Kalau butuh keputusan, tetap muncul di "Butuh keputusan".`),
  ...s.tasks.filter((t) => t.threadId === id && WAITING.includes(t.state)).map((t) => `Task "${t.title}" masih nunggu keputusan lu, dan tetap ada di "Butuh keputusan".`),
];

export function EditDialog({ edit, selected, onClose }: { edit: Edit; selected: string | null; onClose: () => void }) {
  const { s, act, open, notice } = useApp();
  const thread = s.threads.find((t) => t.id === edit.id);
  if (!thread) return null;
  const patch = (p: object) => act(() => post(`threads/${thread.id}`, p));
  if (edit.kind !== "delete") return <Fields kind={edit.kind} thread={thread} topics={[...new Set(s.threads.flatMap((t) => t.topic ?? []))]} act={act} onClose={onClose} />;
  const remove = async () => {
    if (!(await patch({ deleted: true }))) return;
    onClose();
    const here = thread.id === selected;
    if (here) open(s.threads.find((t) => t.id !== thread.id && !t.archived)?.id ?? null);
    notice(`"${thread.title}" dihapus.`, async () => {
      if ((await patch({ deleted: false })) && here) open(thread.id);
    });
  };
  return <Remove title={thread.title} busy={busyIn(s, thread.id)} onRemove={remove} onClose={onClose} />;
}

function Remove({ title, busy, onRemove, onClose }: { title: string; busy: string[]; onRemove: () => Promise<void>; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [gone, setGone] = useState(false);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <Dialog title="Hapus obrolan" onClose={onClose}>
      <h2>Hapus "{title}"?</h2>
      {busy.length > 0 && <ul className="flags">{busy.map((b) => <li key={b}>{b}</li>)}</ul>}
      <p>Obrolannya pindah ke Sampah dan masih bisa dipulihkan lewat Cari. Task, aset, file, dan keputusan proyek nggak ikut kehapus.</p>
      <div className="row end">
        <button type="button" ref={cancel} onClick={onClose}>Batal</button>
        <button type="button" className="danger" disabled={gone} onClick={() => { setGone(true); void onRemove().finally(() => setGone(false)); }}>Hapus</button>
      </div>
    </Dialog>
  );
}

function Fields({ kind, thread, topics, act, onClose }: { kind: "rename" | "move"; thread: Topic; topics: string[]; act: Act; onClose: () => void }) {
  const rename = kind === "rename";
  const [value, setValue] = useState(rename ? thread.title : (thread.topic ?? ""));
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const save = async (v: string) => (await act(() => post(`threads/${thread.id}`, rename ? { title: v } : { topic: v.trim() || null }))) && onClose();
  return (
    <Dialog title={rename ? "Ganti nama" : "Pindah ke topik"} onClose={onClose}>
      <h2>{rename ? "Ganti nama" : "Pindah ke topik"}</h2>
      <form onSubmit={(e) => { e.preventDefault(); void save(value); }}>
        <label>{rename ? "Judul" : "Topik"}<input ref={input} value={value} maxLength={rename ? 80 : 40} placeholder={rename ? "" : "Misalnya nama monster atau area"} onChange={(e) => setValue(e.target.value)} /></label>
        {!rename && topics.length > 0 && <div className="row">{topics.map((t) => <button key={t} type="button" aria-pressed={t === value} onClick={() => setValue(t)}>{t}</button>)}</div>}
        {!rename && <p>Keputusan yang dikunci dibagi ke semua obrolan di topik yang sama.</p>}
        <div className="row end">
          {!rename && thread.topic && <button type="button" onClick={() => void save("")}>Keluarin dari topik</button>}
          <button type="submit" className="primary" disabled={rename && !value.trim()}>Simpan</button>
        </div>
      </form>
    </Dialog>
  );
}
