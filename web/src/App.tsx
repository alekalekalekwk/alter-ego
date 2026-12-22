import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { type Approval, type Brief, CHAT, RUNNING, type Review, type State, type Task, type TimelineEvent } from "../../shared.ts";
import { ChatView, type Draft } from "./ChatView.tsx";
import { ImagePicker, useImages } from "./Images.tsx";
import { useAlerts } from "./useAlerts.ts";
import { post, useStudio } from "./useStudio.ts";

const STATUS: Record<State, string> = {
  briefing: "ChatGPT nulis brief",
  brief_ready: "Brief nunggu lu",
  crafting: "ChatGPT bikin aset",
  building: "Claude ngerjain",
  reviewing: "ChatGPT nge-review",
  result_ready: "Hasil nunggu lu",
  done: "Selesai",
  stopped: "Berhenti",
  failed: "Gagal",
};

const STEPS: { state: State; who: string; label: string }[] = [
  { state: "briefing", who: "chatgpt", label: "Brief" },
  { state: "brief_ready", who: "lu", label: "Lu cek" },
  { state: "crafting", who: "chatgpt", label: "Bikin aset" },
  { state: "building", who: "claude", label: "Dikerjain" },
  { state: "reviewing", who: "chatgpt", label: "Review" },
  { state: "result_ready", who: "lu", label: "Lu terima" },
];

export function App() {
  const [selected, setSelected] = useState<string | null>(() => location.hash.slice(1) || null);
  const { snapshot, events, online } = useStudio(selected);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const alerts = useAlerts(snapshot);

  const open = (id: string | null) => {
    history.replaceState(null, "", id ? `#${id}` : location.pathname);
    setError(null);
    setDraft(null);
    setSelected(id);
  };
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  if (!snapshot) return <p className="boot">{online ? "Nyambungin…" : "Server Duo Studio nggak jalan. Nyalain dengan pnpm dev."}</p>;
  const task = snapshot.tasks.find((t) => t.id === selected);
  const asks = snapshot.approvals.filter((a) => a.taskId === task?.id);
  const needsYou = (t: Task) =>
    t.state === "brief_ready" || t.state === "result_ready" || snapshot.approvals.some((a) => a.taskId === t.id);

  return (
    <div className="app">
      <nav className="side" aria-label="Task">
        <h1>Duo Studio</h1>
        <button className="new" aria-current={(!task && selected !== CHAT) || undefined} onClick={() => open(null)}>Task baru</button>
        <button className="new" aria-current={selected === CHAT || undefined} onClick={() => open(CHAT)}>
          Obrolan{snapshot.chat.busy ? ` (${NAMES[snapshot.chat.busy]} ngejawab)` : ""}
        </button>
        <ul>
          {snapshot.tasks.map((t) => (
            <li key={t.id}>
              <button className={needsYou(t) ? "needs" : ""} aria-current={t.id === selected || undefined} onClick={() => open(t.id)}>
                <strong>{t.title}</strong>
                <span>{status(t, snapshot.activeTaskId, snapshot.approvals)}</span>
              </button>
            </li>
          ))}
        </ul>
        {alerts.canAsk && <button className="notify" onClick={alerts.ask}>Kabarin gue kalau giliran gue</button>}
      </nav>
      <main>
        {!online && <p className="alert" role="alert">Koneksi ke server putus. Nyoba nyambung lagi…</p>}
        {selected === CHAT ? (
          <ChatView chat={snapshot.chat} events={events} act={act} error={error} makeTask={(d) => {
            open(null);
            setDraft(d);
          }} />
        ) : task ? (
          <TaskView key={task.id} task={task} events={events} asks={asks} waiting={RUNNING.includes(task.state) && snapshot.activeTaskId !== task.id} act={act} error={error} />
        ) : (
          <NewTask key={draft ? "draft" : "kosong"} draft={draft} act={act} open={open} error={error} />
        )}
      </main>
    </div>
  );
}

function status(t: Task, activeId: string | null, approvals: Approval[]) {
  const ask = approvals.find((a) => a.taskId === t.id);
  if (ask) return `${NAMES[ask.lane]} minta izin`;
  if (RUNNING.includes(t.state) && t.id !== activeId) return "Ngantre";
  return STATUS[t.state];
}

/** Aset cuma muncul di langkah kalau task-nya emang bisa bikin aset. */
function stepsFor(t: Task) {
  const assets = (t.useBlender || t.useAudio) && (!t.brief || (t.brief.assets?.length ?? 0) > 0);
  const claude = !assets || t.brief?.needs_claude !== false || !!t.report;
  return STEPS.filter((s) => (s.state !== "crafting" || assets) && (s.state !== "building" || claude));
}

export const TOOLS = [
  { key: "useStudio", name: "Roblox Studio", text: "Dua AI bisa baca place yang lagi kebuka. Setiap Claude mau ngubah sesuatu, dia minta izin dulu." },
  { key: "useBlender", name: "Blender", text: "ChatGPT bikin model 3D di file terpisah. Scene yang lagi lu buka nggak kesentuh." },
  { key: "useAudio", name: "ElevenLabs", text: "ChatGPT bikin SFX, musik, dan suara. Setiap generate minta izin dan nampilin perkiraan biayanya." },
] as const;

export type Act = (fn: () => Promise<unknown>) => Promise<boolean>;

function NewTask({ draft, act, open, error }: { draft: Draft | null; act: Act; open: (id: string) => void; error: string | null }) {
  const [request, setRequest] = useState(draft?.request ?? "");
  const [tools, setTools] = useState({ useStudio: draft?.useStudio ?? false, useBlender: draft?.useBlender ?? false, useAudio: draft?.useAudio ?? false });
  const pics = useImages(draft?.images);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    await act(async () => open((await post<Task>("tasks", { request, images: pics.images, ...tools })).id));
    setBusy(false);
  };
  return (
    <form className="compose" onSubmit={submit}>
      <label htmlFor="request">Mau bikin apa di game lu?</label>
      <p>ChatGPT nulis brief-nya dulu. Claude baru mulai setelah lu setuju.</p>
      <textarea id="request" autoFocus rows={7} value={request} onChange={(e) => setRequest(e.target.value)} onPaste={pics.onPaste} placeholder="Contoh: script pintu toko yang kebuka pelan waktu pemain deket, terus nutup lagi setelah 3 detik." />
      <ImagePicker state={pics} />
      <fieldset>
        <legend>Sambungin ke</legend>
        {TOOLS.map(({ key, name, text }) => (
          <label className="check" key={key}>
            <input type="checkbox" checked={tools[key]} onChange={(e) => setTools({ ...tools, [key]: e.target.checked })} />
            <span><strong>{name}</strong>{text}</span>
          </label>
        ))}
      </fieldset>
      {error && <p className="alert" role="alert">{error}</p>}
      <button className="primary" disabled={busy || pics.busy || !request.trim()}>Minta brief</button>
    </form>
  );
}

/** Nempel di bawah sampai user sendiri yang scroll ke atas. */
export function useStickyScroll(deps: unknown[]) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const stick = () => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  };
  useEffect(stick, deps);
  const onScroll = () => {
    const el = ref.current!;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    pinned.current = atBottom || (pinned.current && el.scrollTop >= lastTop.current);
    lastTop.current = el.scrollTop;
  };
  return { ref, onScroll, onLoadCapture: stick };
}

function TaskView({ task, events, asks, waiting, act, error }: {
  task: Task; events: TimelineEvent[]; asks: Approval[]; waiting: boolean; act: Act; error: string | null;
}) {
  const scroll = useStickyScroll([events.length, asks.length, task.state]);

  const at = task.state === "stopped" || task.state === "failed" ? task.resumeState : task.state;
  const steps = stepsFor(task);
  const current = task.state === "done" ? steps.length : steps.findIndex((s) => s.state === at);

  return (
    <>
      <header className="top">
        <h2>{task.title}</h2>
        {RUNNING.includes(task.state) && <button onClick={() => act(() => post(`tasks/${task.id}/stop`))}>Hentiin</button>}
      </header>
      <ol className="steps">
        {steps.map((s, i) => (
          <li key={s.state} className={`${s.who} ${i < current ? "past" : i === current ? "now" : ""}`} aria-current={i === current ? "step" : undefined}>
            {s.label}
          </li>
        ))}
      </ol>
      <div className="lanes" {...scroll}>
        <div className="heads" aria-hidden="true"><span className="chatgpt">ChatGPT, art director</span><span className="claude">Claude, programmer</span></div>
        {group(events).map((g) => <Entry key={g[0]!.id} events={g} />)}
        {RUNNING.includes(task.state) && !asks.length && (
          <p className={`working ${waiting ? "" : task.state === "building" ? "claude" : "chatgpt"}`} role="status">
            {waiting ? "Ngantre, nunggu task lain selesai." : `${STATUS[task.state]}…`}
          </p>
        )}
      </div>
      <Decision task={task} asks={asks} act={act} error={error} />
    </>
  );
}

/** Tool yang berurutan dari AI yang sama digabung, biar timeline nggak penuh. */
export function group(events: TimelineEvent[]) {
  const out: TimelineEvent[][] = [];
  for (const e of events) {
    const last = out.at(-1);
    if (e.kind === "tool" && last?.[0]!.kind === "tool" && last[0]!.lane === e.lane) last.push(e);
    else out.push([e]);
  }
  return out;
}

export const NAMES = { lu: "Lu", chatgpt: "ChatGPT", claude: "Claude", app: "Duo Studio" };

export function Entry({ events }: { events: TimelineEvent[] }) {
  const e = events[0]!;
  let body: ReactNode;
  if (e.kind === "tool" && e.lane === "lu") {
    body = <p className="tools">{events.map((t) => t.text).join(", ")}</p>;
  } else if (e.kind === "tool") {
    body = (
      <details className="tools">
        <summary>{events.length === 1 ? e.text : `${events.length} langkah, terakhir: ${events.at(-1)!.text}`}</summary>
        <ul>{events.map((t) => <li key={t.id}>{t.text}</li>)}</ul>
      </details>
    );
  } else if (e.kind === "image") {
    body = <a href={`/images/${e.text}`} target="_blank" rel="noreferrer"><img src={`/images/${e.text}`} alt={`Gambar dari ${NAMES[e.lane]}`} /></a>;
  } else if (e.kind === "audio") body = <audio controls preload="metadata" src={`/images/${e.text}`} />;
  else if (e.kind === "brief") body = <BriefView brief={JSON.parse(e.text)} />;
  else if (e.kind === "review") body = <ReviewView review={JSON.parse(e.text)} />;
  else if (e.kind === "error") body = <p className="error">{e.text}</p>;
  else body = <Markdown>{e.text}</Markdown>;
  return (
    <article className={`entry ${e.lane} ${e.kind}`}>
      <h3>{NAMES[e.lane]}</h3>
      {body}
    </article>
  );
}

function BriefView({ brief: b }: { brief: Brief }) {
  return (
    <>
      <h4>{b.title}</h4>
      <p>{b.summary}</p>
      <h5>Arah visual</h5><Markdown>{b.visual_direction}</Markdown>
      <h5>Catatan teknis</h5><Markdown>{b.technical_notes}</Markdown>
      <h5>Yang dibuat</h5><List items={b.deliverables} />
      <h5>Kriteria selesai</h5><List items={b.acceptance} />
      {b.assets?.length > 0 && <><h5>Aset yang dibikin ChatGPT</h5><List items={b.assets} /></>}
    </>
  );
}

function ReviewView({ review: r }: { review: Review }) {
  return (
    <>
      <h4>{r.verdict === "approve" ? "Lolos review" : "Perlu revisi"}</h4>
      <Markdown>{r.summary}</Markdown>
      {r.issues.length > 0 && <><h5>Buat Claude</h5><List items={r.issues} /></>}
      {r.asset_issues?.length > 0 && <><h5>Buat ChatGPT</h5><List items={r.asset_issues} /></>}
    </>
  );
}

const List = ({ items }: { items: string[] }) => <ul>{items.map((i) => <li key={i}>{i}</li>)}</ul>;

const ACTIONS: Record<string, string> = {
  execute_blender_code_for_cli: "ngejalanin script Blender",
  creative_generate_in_flow: "generate audio, ini makan kredit",
  creative_generate_speech: "generate suara, ini makan kredit",
  mcp__Roblox_Studio__execute_luau: "ngejalanin Luau di Studio",
  mcp__Roblox_Studio__open_cloud_invoke: "manggil Roblox Open Cloud, hasil upload permanen",
};

/** Satu-satunya tempat kuning di app: semua yang nunggu keputusan user. */
function Decision({ task, asks, act, error }: { task: Task; asks: Approval[]; act: Act; error: string | null }) {
  const [note, setNote] = useState("");
  const alert = error && <p className="alert" role="alert">{error}</p>;
  const ask = asks[0];

  if (ask) {
    const answer = async (decision: string) =>
      (await act(() => post(`approvals/${ask.id}`, { decision, note: decision === "deny" ? note : undefined }))) && setNote("");
    return (
      <section className="decide" aria-label="Izin">
        <h3>{NAMES[ask.lane]} mau {ACTIONS[ask.tool] ?? `pakai ${ask.tool.replace(/^mcp__.+?__/, "")}`}</h3>
        <pre tabIndex={0}>{ask.detail}</pre>
        {ask.lane === "claude" && (
          <>
            <label htmlFor="why">Arahan kalau ditolak (opsional)</label>
            <textarea id="why" rows={1} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Misalnya: taruh di ServerStorage aja" />
          </>
        )}
        {alert}
        <div className="row">
          <button className="primary" onClick={() => answer("once")}>Izinin sekali</button>
          {!ask.onceOnly && <button onClick={() => answer("task")}>Izinin selama task ini</button>}
          <button onClick={() => answer("deny")}>{note.trim() && ask.lane === "claude" ? "Tolak dan kirim arahan" : "Tolak"}</button>
        </div>
      </section>
    );
  }

  if (task.state === "stopped" || task.state === "failed") {
    return (
      <section className="decide" aria-label="Lanjutin">
        <h3>{task.state === "failed" ? "Task-nya gagal di tengah jalan" : "Task-nya berhenti"}</h3>
        {alert}
        <div className="row">
          <button className="primary" onClick={() => act(() => post(`tasks/${task.id}/resume`))}>Lanjutin dari tahap ini</button>
        </div>
      </section>
    );
  }

  if (task.state !== "brief_ready" && task.state !== "result_ready") return alert || null;
  const isBrief = task.state === "brief_ready";
  const revise = async (who?: string) => (await act(() => post(`tasks/${task.id}/revise`, { note, who }))) && setNote("");
  const unresolved = !isBrief && task.review?.verdict === "revise";
  return (
    <section className="decide" aria-label="Keputusan">
      <h3>
        {isBrief ? "Brief-nya udah pas?" : unresolved ? "ChatGPT masih nemu masalah setelah 2 revisi. Terima atau minta ubah?" : "ChatGPT udah ngelolosin. Hasilnya lu terima?"}
      </h3>
      <label htmlFor="note">Catatan perubahan</label>
      <textarea id="note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder={isBrief ? "Misalnya: warnanya lebih hangat" : "Misalnya: pintunya kecepetan"} />
      {alert}
      <div className="row">
        <button className="primary" onClick={() => act(() => post(`tasks/${task.id}/approve`))}>
          {isBrief ? "Setujui, suruh Claude kerjain" : "Terima hasil"}
        </button>
        <button disabled={!note.trim()} onClick={() => revise()}>{isBrief ? "Minta ChatGPT ubah brief" : "Minta Claude ubah"}</button>
        {!isBrief && (task.useBlender || task.useAudio) && (
          <button disabled={!note.trim()} onClick={() => revise("chatgpt")}>Minta ChatGPT ubah aset</button>
        )}
      </div>
    </section>
  );
}
