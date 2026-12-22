import { useCallback, useEffect, useState } from "react";
import { RUNNING, type Snapshot, type Thread as Topic, WAITING } from "../../shared.ts";
import { Composer } from "./Composer.tsx";
import { Icon } from "./icons.tsx";
import { ContextPanel, TaskPanel } from "./Panel.tsx";
import { Search, type Source } from "./Search.tsx";
import { Thread } from "./Thread.tsx";
import { type Act, Dialog, type PanelId, Studio, useWidth } from "./ui.tsx";
import { needs, useAlerts } from "./useAlerts.ts";
import { post, useStudio } from "./useStudio.ts";

const hash = () => location.hash.slice(1) || null;

export function App() {
  const { snapshot: s, online } = useStudio();
  const [selected, setSelected] = useState<string | null>(hash);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<Source | null>(null);
  const [inbox, setInbox] = useState(false);
  const [panel, setPanel] = useState<PanelId>(null);
  const [editing, setEditing] = useState(false);
  const width = useWidth();
  const [side, setSide] = useState(innerWidth >= 960);
  const alerts = useAlerts(s);

  useEffect(() => setSide(width >= 960), [width >= 960]);
  useEffect(() => {
    const fn = () => setSelected(hash());
    addEventListener("hashchange", fn);
    return () => removeEventListener("hashchange", fn);
  }, []);
  const open = useCallback((id: string | null) => {
    history.replaceState(null, "", id ? `#${id}` : location.pathname);
    setSelected(id);
    setError(null);
    setPanel((p) => (p?.kind === "task" ? null : p));
    if (innerWidth < 960) setSide(false);
  }, []);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey) return;
      if (e.key === "k") setSearch("duo");
      else if (e.key === "n") open(null);
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", fn);
    return () => removeEventListener("keydown", fn);
  }, [open]);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 9_000);
    return () => clearTimeout(t);
  }, [error]);

  const act: Act = async (fn) => {
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  if (!s) return <p className="boot">{online ? "Menyambungkan…" : "Duo Studio belum jalan. Tutup lalu buka lagi app-nya."}</p>;
  const thread = s.threads.find((t) => t.id === selected);
  const waiting = needs(s);
  const task = panel?.kind === "task" ? s.tasks.find((t) => t.id === panel.id) : undefined;
  const docked = width >= 1180;
  const content = panel && (task ? <TaskPanel key={task.id} task={task} /> : panel.kind === "context" ? <ContextPanel thread={thread} onImport={() => { setPanel(null); setSearch("codex"); }} /> : null);

  return (
    <Studio.Provider value={{ s, act, open, panel: setPanel }}>
      <div className={`app ${side ? "" : "noside"}`}>
        {side && (
          <nav className="side" aria-label="Percakapan">
            <div className="brand"><i /><b>Duo Studio</b></div>
            <button type="button" aria-current={!thread || undefined} onClick={() => open(null)}><Icon name="plus" />Obrolan baru</button>
            <button type="button" onClick={() => setSearch("duo")}><Icon name="find" />Cari<kbd>⌘K</kbd></button>
            <button type="button" onClick={() => (waiting.length === 1 ? open(waiting[0]!.threadId) : setInbox(true))}><Icon name="inbox" />Butuh keputusan{waiting.length > 0 && <em>{waiting.length}</em>}</button>
            <Topics s={s} selected={selected} open={open} />
            <div className="bottom">
              {alerts.canAsk && <button type="button" onClick={alerts.ask}><Icon name="bell" />Kabarin gua</button>}
              <button type="button" onClick={() => setPanel({ kind: "context" })}><Icon name="book" />Konteks proyek{s.visual.proposal && <em>1</em>}</button>
              {s.simulation && <p className="sim">Mode simulasi. Nggak ada aksi nyata.</p>}
            </div>
          </nav>
        )}
        {side && width < 960 && <button type="button" className="shade" aria-label="Tutup sidebar" onClick={() => setSide(false)} />}
        <main>
          <header className="bar">
            <button type="button" className="iconbtn" aria-label={side ? "Tutup sidebar" : "Buka sidebar"} onClick={() => setSide(!side)}><Icon name="panel" /></button>
            <p><span>{thread?.topic ?? s.project}</span><b title={thread?.title}>{thread?.title ?? "Obrolan baru"}</b></p>
            {thread && <button type="button" className="iconbtn" aria-label="Atur obrolan" onClick={() => setEditing(true)}><Icon name="dots" /></button>}
            <button type="button" className="ctx" aria-pressed={panel?.kind === "context"} onClick={() => setPanel(panel?.kind === "context" ? null : { kind: "context" })}>Konteks<Icon name="book" /></button>
          </header>
          {!online && <p className="offline" role="alert">Sambungan ke app putus. Yang kelihatan ini kondisi terakhir.</p>}
          {thread ? <Thread key={thread.id} thread={thread} online={online} /> : (
            <div className="hero">
              <p>{s.project}</p>
              <h1>Mau garap apa hari ini?</h1>
              <Composer key="baru" threadId={null} focus />
              <p>Cerita aja maunya apa. ChatGPT yang ngatur siapa yang ngerjain. <button type="button" className="link" onClick={() => setSearch("codex")}>Lanjutkan chat lama</button></p>
            </div>
          )}
        </main>
        {content && docked && <aside className="panel" aria-label="Detail"><button type="button" className="x" aria-label="Tutup panel" onClick={() => setPanel(null)}><Icon name="close" /></button>{content}</aside>}
        {content && !docked && <Dialog title="Detail" className="panel" onClose={() => setPanel(null)}>{content}</Dialog>}
        {search && <Search key={search} start={search} onClose={() => setSearch(null)} />}
        {inbox && (
          <Dialog title="Butuh keputusan" className="search" onClose={() => setInbox(false)}>
            <h2>Butuh keputusan</h2>
            <ul className="hits">
              {waiting.map((n) => <li key={n.key}><button type="button" onClick={() => { open(n.threadId); setInbox(false); }}><strong>{n.text}</strong><span>{s.threads.find((t) => t.id === n.threadId)?.topic ?? ""}</span></button></li>)}
              {!waiting.length && <li className="empty">Nggak ada yang nunggu lu.</li>}
            </ul>
          </Dialog>
        )}
        {editing && thread && <EditThread thread={thread} onClose={() => setEditing(false)} act={act} topics={topicsOf(s)} onArchive={() => open(null)} />}
        {error && <div className="toast" role="alert">{error}<button type="button" aria-label="Tutup pesan" onClick={() => setError(null)}><Icon name="close" /></button></div>}
      </div>
    </Studio.Provider>
  );
}

const topicsOf = (s: Snapshot) => [...new Set(s.threads.flatMap((t) => t.topic ?? []))];

function Topics({ s, selected, open }: { s: Snapshot; selected: string | null; open: (id: string) => void }) {
  const shown = s.threads.filter((t) => !t.archived);
  const row = (t: Topic) => {
    const tasks = s.tasks.filter((x) => x.threadId === t.id);
    const wait = tasks.some((x) => WAITING.includes(x.state)) || s.actions.some((a) => a.threadId === t.id);
    const run = s.chat?.threadId === t.id || tasks.some((x) => RUNNING.includes(x.state));
    return (
      <li key={t.id}>
        <button type="button" title={t.title} aria-current={t.id === selected || undefined} onClick={() => open(t.id)}>
          <span>{t.title}</span>{wait ? <i className="dot wait" aria-label="Butuh keputusan" /> : run ? <i className="dot run" aria-label="Lagi jalan" /> : null}
        </button>
      </li>
    );
  };
  const pinned = shown.filter((t) => t.pinned);
  const rest = shown.filter((t) => !t.pinned);
  return (
    <div className="topics">
      {pinned.length > 0 && <><h2>Disematkan</h2><ul>{pinned.map(row)}</ul></>}
      <h2>{s.project}</h2>
      {[...new Set(rest.flatMap((t) => t.topic ?? []))].map((topic) => (
        <details key={topic} open><summary><Icon name="folder" />{topic}</summary><ul>{rest.filter((t) => t.topic === topic).map(row)}</ul></details>
      ))}
      <ul>{rest.filter((t) => !t.topic).map(row)}</ul>
      {!shown.length && <p className="empty">Belum ada obrolan.</p>}
    </div>
  );
}

function EditThread({ thread, topics, act, onClose, onArchive }: { thread: Topic; topics: string[]; act: Act; onClose: () => void; onArchive: () => void }) {
  const [title, setTitle] = useState(thread.title);
  const [topic, setTopic] = useState(thread.topic ?? "");
  const save = async (patch: Partial<Topic>) => (await act(() => post(`threads/${thread.id}`, patch))) && onClose();
  return (
    <Dialog title="Atur obrolan" onClose={onClose}>
      <h2>Atur obrolan</h2>
      <form onSubmit={(e) => { e.preventDefault(); void save({ title, topic: topic.trim() || null }); }}>
        <label>Judul<input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} /></label>
        <label>Topik<input value={topic} maxLength={40} list="topik" placeholder="Misalnya nama monster atau area" onChange={(e) => setTopic(e.target.value)} /></label>
        <datalist id="topik">{topics.map((t) => <option key={t} value={t} />)}</datalist>
        <p>Keputusan yang dikunci dibagi ke semua obrolan di topik yang sama.</p>
        <div className="row end">
          <button type="button" onClick={() => save({ pinned: !thread.pinned })}>{thread.pinned ? "Lepas sematan" : "Sematkan"}</button>
          <button type="button" onClick={async () => { if (await save({ archived: !thread.archived }) && !thread.archived) onArchive(); }}>{thread.archived ? "Pulihkan" : "Arsipkan"}</button>
          <button type="submit" className="primary" disabled={!title.trim()}>Simpan</button>
        </div>
      </form>
    </Dialog>
  );
}
