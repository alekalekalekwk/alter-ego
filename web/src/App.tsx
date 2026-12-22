import { useCallback, useEffect, useState } from "react";
import { needs, type Thread as Topic } from "../../shared.ts";
import { Permissions } from "./Access.tsx";
import { DropZone } from "./Attach.tsx";
import { Composer } from "./Composer.tsx";
import { loadDrafts } from "./drafts.ts";
import { Icon } from "./icons.tsx";
import { Inbox } from "./Inbox.tsx";
import { Lightbox, type Shot } from "./Lightbox.tsx";
import { Memory } from "./Memory.tsx";
import { ContextPanel, CoordPanel, FilesPanel, JobsPanel, RunPanel, TaskPanel } from "./Panel.tsx";
import { Permit } from "./Permit.tsx";
import { Search, type Source } from "./Search.tsx";
import { type Edit, EditDialog, Topics, useThreadMenu } from "./Sidebar.tsx";
import { Thread } from "./Thread.tsx";
import { type Act, Dialog, type Item, Menu, type PanelId, Studio, Toast, useApp, useWidth } from "./ui.tsx";
import { useAlerts } from "./useAlerts.ts";
import { TeamList } from "./Team.tsx";
import { useStudio } from "./useStudio.ts";

/** Kosong berarti chat utama ChatGPT. */
const hash = () => location.hash.slice(1) || "main";

export function App() {
  const { snapshot: s, online } = useStudio();
  const [picked, setSelected] = useState<string | null>(hash);
  const selected = picked === "main" ? (s?.main ?? null) : picked === "new" ? null : picked;
  const [permitId, setPermit] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<Source | null>(null);
  const [inbox, setInbox] = useState(false);
  const [panel, setPanel] = useState<PanelId>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [goal, setGoal] = useState<{ id: string; n: number } | null>(null);
  const [shots, setShots] = useState<{ items: Shot[]; at: number } | null>(null);
  const [popup, setPopup] = useState<{ items: Item[]; x: number; y: number; n: number } | null>(null);
  const [said, setSaid] = useState<{ text: string; undo?: () => Promise<unknown> } | null>(null);
  const [ready, setReady] = useState(false);
  const width = useWidth();
  const [side, setSide] = useState(innerWidth >= 960);
  const alerts = useAlerts(s);

  useEffect(() => setSide(width >= 960), [width >= 960]);
  useEffect(() => void loadDrafts().then(() => setReady(true)), []);
  useEffect(() => {
    if (!said) return;
    const t = setTimeout(() => setSaid(null), 8_000);
    return () => clearTimeout(t);
  }, [said]);
  useEffect(() => {
    const fn = () => setSelected(hash());
    addEventListener("hashchange", fn);
    return () => removeEventListener("hashchange", fn);
  }, []);
  const open = useCallback((id: string | null) => {
    history.replaceState(null, "", `#${id ?? "new"}`);
    setSelected(id);
    setError(null);
    setPanel((p) => (p?.kind === "context" ? p : null));
    if (innerWidth < 960) setSide(false);
  }, []);
  // Task yang baru dibikin bisa belum ada di kabar terakhir dari server, jadi obrolannya dibuka begitu datanya sampai.
  const target = goal ? s?.tasks.find((t) => t.id === goal.id)?.threadId : undefined;
  useEffect(() => {
    if (target) open(target);
  }, [goal?.n, target]);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      const key = e.key.toLowerCase();
      if (key === "s" && e.shiftKey) setSide((v) => !v);
      else if (e.shiftKey) return;
      else if (key === "k") setSearch("duo");
      else if (key === "n") open(null);
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", fn);
    return () => removeEventListener("keydown", fn);
  }, [open]);
  useEffect(() => {
    // File yang jatuh di luar area lampiran nggak boleh kebuka gantiin isi app.
    const fn = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer || !["Files", "text/uri-list"].some((t) => e.dataTransfer!.types.includes(t))) return;
      e.preventDefault();
      if (e.type === "dragover") e.dataTransfer.dropEffect = "none";
    };
    addEventListener("dragover", fn);
    addEventListener("drop", fn);
    return () => {
      removeEventListener("dragover", fn);
      removeEventListener("drop", fn);
    };
  }, []);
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

  const go = (id: string) => setGoal({ id, n: Date.now() });

  const menu = (items: Item[], x: number, y: number, native = false) => {
    if (native && window.duo) void window.duo.menu(items.map((i) => i.label)).then((n) => items[n] && act(items[n].run));
    else setPopup({ items, x, y, n: Date.now() });
  };

  if (!s || !ready) return <p className="boot">{online ? "Menyambungkan…" : "Duo Studio belum jalan. Tutup lalu buka lagi app-nya."}</p>;
  const thread = [...s.threads, ...s.trash].find((t) => t.id === selected);
  const inMemory = selected === "memory";
  const inAccess = selected === "izin";
  const page = inMemory ? "Project Memory" : inAccess ? "Izin dan akses" : null;
  const asking = s.actions.find((a) => a.id === permitId && (a.status === "pending" || a.status === "checking"));
  const waiting = needs(s);
  const task = panel?.kind === "task" ? s.tasks.find((t) => t.id === panel.id) : undefined;
  const docked = width >= 1180;
  const content = !panel ? null
    : task ? <TaskPanel key={`${task.id}${panel.kind === "task" && panel.recover}`} task={task} recover={panel.kind === "task" && panel.recover} />
    : panel.kind === "context" ? <ContextPanel thread={thread} onImport={() => { setPanel(null); setSearch("codex"); }} />
    : panel.kind === "files" ? <FilesPanel role={panel.role} />
    : panel.kind === "jobs" ? <JobsPanel role={panel.role} />
    : panel.kind === "run" ? <RunPanel key={panel.id} id={panel.id} />
    : panel.kind === "coord" ? <CoordPanel key={panel.id} id={panel.id} />
    : null;

  return (
    <Studio.Provider value={{ s, act, open, go, panel: setPanel, permit: setPermit, menu, view: (items, at) => setShots({ items, at }), notice: (text, undo) => setSaid({ text, undo }) }}>
      <div className={`app ${side ? "" : "noside"}`}>
        {side && (
          <nav className="side" aria-label="Percakapan">
            <div className="brand"><i /><b>Duo Studio</b></div>
            <button type="button" aria-current={(!thread && !page) || undefined} onClick={() => open(null)}><Icon name="plus" />Obrolan baru<kbd>⌘N</kbd></button>
            <button type="button" onClick={() => setSearch("duo")}><Icon name="find" />Cari<kbd>⌘K</kbd></button>
            <button type="button" onClick={() => setInbox(true)}><Icon name="inbox" />Butuh keputusan{waiting.length > 0 && <em>{waiting.length}</em>}</button>
            <button type="button" aria-current={inMemory || undefined} onClick={() => { open("memory"); setPanel(null); }}><Icon name="box" />Project Memory{s.memory.conflicts.some((c) => c.status === "open") && <em>{s.memory.conflicts.filter((c) => c.status === "open").length}</em>}</button>
            <div className="lists"><TeamList selected={selected} /><Topics selected={selected} edit={setEdit} /></div>
            <div className="bottom">
              {alerts.canAsk && <button type="button" onClick={alerts.ask}><Icon name="bell" />Kabarin gua</button>}
              <button type="button" onClick={() => setPanel({ kind: "context" })}><Icon name="book" />Konteks proyek{s.visual.proposal && <em>1</em>}</button>
              <button type="button" aria-current={inAccess || undefined} onClick={() => { open("izin"); setPanel(null); }}><Icon name="lock" />Izin dan akses</button>
              {s.simulation && <p className="sim">Mode simulasi. Nggak ada aksi nyata.</p>}
            </div>
          </nav>
        )}
        {side && width < 960 && <button type="button" className="shade" aria-label="Tutup sidebar" onClick={() => setSide(false)} />}
        <main data-drop>
          <header className="bar">
            <button type="button" className="iconbtn" title="⇧⌘S" aria-label={side ? "Tutup sidebar" : "Buka sidebar"} onClick={() => setSide(!side)}><Icon name="panel" /></button>
            <p><span>{thread?.role ? "Tim produksi" : (thread?.topic ?? s.project)}</span><b title={thread?.title}>{page ?? thread?.title ?? "Obrolan baru"}</b></p>
            {thread && !thread.deletedAt && !thread.role && <ThreadMenu thread={thread} edit={setEdit} />}
            <button type="button" className="ctx" aria-pressed={panel?.kind === "context"} onClick={() => setPanel(panel?.kind === "context" ? null : { kind: "context" })}>Konteks<Icon name="book" /></button>
          </header>
          {!online && <p className="offline" role="alert">Sambungan ke app putus. Yang kelihatan ini kondisi terakhir.</p>}
          {inMemory ? <Memory /> : inAccess ? <Permissions /> : thread ? <Thread key={thread.id} thread={thread} online={online} goal={goal} /> : (
            <div className="hero">
              <DropZone k="" />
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
        {inbox && <Inbox onClose={() => setInbox(false)} />}
        {asking && <Permit key={asking.id} item={asking} onClose={() => setPermit(null)} />}
        {edit && <EditDialog key={`${edit.kind}${edit.id}`} edit={edit} selected={selected} onClose={() => setEdit(null)} />}
        {shots && <Lightbox items={shots.items} start={shots.at} onClose={() => setShots(null)} />}
        {popup && <Menu key={popup.n} {...popup} onClose={() => setPopup((p) => (p === popup ? null : p))} />}
        {said && <Toast key={said.text} className="calm" role="status">{said.text}{said.undo && <button type="button" onClick={() => { void said.undo!(); setSaid(null); }}>Urungkan</button>}<button type="button" className="iconbtn" aria-label="Tutup kabar" onClick={() => setSaid(null)}><Icon name="close" /></button></Toast>}
        {error && <Toast key={error} role="alert">{error}<button type="button" aria-label="Tutup pesan" onClick={() => setError(null)}><Icon name="close" /></button></Toast>}
      </div>
    </Studio.Provider>
  );
}

function ThreadMenu({ thread, edit }: { thread: Topic; edit: (e: Edit) => void }) {
  const { menu } = useApp();
  const items = useThreadMenu(edit);
  return (
    <button type="button" className="iconbtn" aria-label="Menu obrolan" aria-haspopup="menu" onClick={(e) => {
      const b = e.currentTarget.getBoundingClientRect();
      menu(items(thread), b.left, b.bottom + 4);
    }}><Icon name="dots" /></button>
  );
}
