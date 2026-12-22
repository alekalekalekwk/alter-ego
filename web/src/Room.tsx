import { Fragment, useEffect, useState } from "react";
import { type Action as Permission, COORDINATOR, ROLE_STATE, type ProgressItem, type Task, type TimelineEvent } from "../../shared.ts";
import { Shown } from "./Lightbox.tsx";
import { Evidence } from "./Media.tsx";
import { NextCard } from "./Next.tsx";
import { Rich } from "./Rich.tsx";
import { Avatar, clock, RunCard, useTick } from "./Team.tsx";
import { Action, Person, tint, useApp, useRole } from "./ui.tsx";
import { load, post } from "./useStudio.ts";

/** Judul chat peran: siapa, lagi apa, dan task mana. Semuanya dari eksekusi yang hidup. */
export function RoomHead({ role: id }: { role: string }) {
  const { s, panel } = useApp();
  const role = useRole(id);
  const a = s.team[id];
  useTick(!!a?.since);
  if (!a) return null;
  const recent = a.task?.id ?? [...s.tasks].sort((x, y) => y.updatedAt - x.updatedAt).find((t) => t.stages.some((x) => x.role === id && x.attempt > 0))?.id;
  return (
    <div className="roomhead" style={tint(role.color)}>
      <Avatar id={id} state={a.state} />
      <div>
        <p><strong>{role.name}</strong> {role.title} <span className={`chip ${a.state}`}>{ROLE_STATE[a.state]}</span></p>
        <small>{a.task ? `${a.task.topic ? `${a.task.topic} / ` : ""}${a.task.title}, ${a.task.stageTitle}` : a.note}{a.since && `. Jalan ${clock(Date.now() - a.since)}`}</small>
        {a.task && ["permission", "blocked", "offline", "working", "reviewing"].includes(a.state) && <small className={["working", "reviewing"].includes(a.state) ? "" : "why"}>{a.note}</small>}
      </div>
      <div className="tabs">
        <button type="button" disabled={!recent} onClick={() => recent && panel({ kind: "task", id: recent })}>{a.task ? "Task sekarang" : "Task terakhir"}</button>
        <button type="button" onClick={() => panel({ kind: "files", role: id })}>File</button>
        <button type="button" onClick={() => panel({ kind: "jobs", role: id })}>Riwayat</button>
      </div>
    </div>
  );
}

type Block = { key: number; events: TimelineEvent[]; kind: "steps" | "progress" | "pics" | "one" };

/** Langkah teknis digabung, dan daftar progres cuma ditampilin versi terakhirnya. */
export function blocks(events: TimelineEvent[]): Block[] {
  const latest = new Map<string, number>();
  const slot = (e: TimelineEvent) => `${e.taskId}:${e.meta?.stage}:${e.meta?.attempt}`;
  for (const e of events) if (e.kind === "progress") latest.set(slot(e), e.id);
  const out: Block[] = [];
  for (const e of events) {
    if (e.kind === "progress") {
      if (latest.get(slot(e)) === e.id) out.push({ key: e.id, events: [e], kind: "progress" });
    } else if (e.kind === "tool") {
      const last = out.findLast((b) => b.kind !== "progress");
      if (last?.kind === "steps" && last.events[0]!.taskId === e.taskId && last.events[0]!.lane === e.lane) last.events.push(e);
      else out.push({ key: e.id, events: [e], kind: "steps" });
    } else if (e.kind === "image") {
      const last = out.at(-1);
      if (last?.kind === "pics" && last.events[0]!.taskId === e.taskId && last.events[0]!.lane === e.lane) last.events.push(e);
      else out.push({ key: e.id, events: [e], kind: "pics" });
    } else out.push({ key: e.id, events: [e], kind: "one" });
  }
  return out;
}

const LABEL: Record<string, string> = { assignment: "Penugasan", correction: "Brief perbaikan", review: "Hasil review", question: "Nanya", result: "Laporan hasil", answer: "Jawaban", note: "Catatan", scope: "Perubahan scope" };
const SENT = { sent: "Terkirim, belum diterima", delivered: "", failed: "Nggak sampai" };

export function RoomEntry({ block, role, threadId, newest }: { block: Block; role: string; threadId: string; newest: boolean }) {
  const { s } = useApp();
  const e = block.events[0]!;
  const name = (id: string) => (id === "lu" ? "Lu" : id === "app" ? "Duo Studio" : (s.roles.find((r) => r.id === id)?.name ?? id));
  if (block.kind === "steps") return <Steps events={block.events} live={newest && s.run?.role === role && s.run.taskId === e.taskId} />;
  if (block.kind === "progress") return <Progress items={JSON.parse(e.text)} />;
  if (block.kind === "pics") return <div className={`entry ${e.lane === "lu" ? "mine" : ""}`}><div className="body"><div className={block.events.length > 1 ? "multi" : ""}>{block.events.map((x, i) => <Shown key={x.id} shot={{ src: `/images/${x.text}`, name: `Gambar ${i + 1}`, alt: `Gambar ${i + 1} dari ${e.lane === "lu" ? "owner" : name(e.lane)}` }} />)}</div></div></div>;
  if (e.kind === "run") return <Ran id={e.text} />;
  if (e.kind === "permit") return <PermitRow id={e.text} />;
  if (e.kind === "intent") return <Choice event={e} threadId={threadId} />;
  const task = s.tasks.find((t) => t.id === (e.meta?.taskId ?? e.taskId));
  if (e.kind === "status") return <div className="statusnote"><small>Dari catatan app, tanpa manggil AI</small><Rich text={e.text} id={e.id} />{task && e.meta?.artifacts.length ? <Shots task={task} e={e} /> : null}</div>;
  if (e.kind === "error") return <p className="problem" role="alert">{e.text}</p>;
  const sender = e.lane === "lu" ? null : e.lane;
  const type = e.meta && LABEL[e.meta.type];
  const text = e.kind === "internal" ? e.text.replace(/^Ke [^:]+: /, "") : e.text;
  if (!sender) return <div className="entry mine"><div className="body"><Rich text={text} id={e.id} /></div>{type && <small className="to">{type} buat {name(e.meta!.to)}</small>}</div>;
  if (sender === "app") return <p className="note">{e.text}</p>;
  const other = sender !== role;
  return (
    <div className={`entry ${other ? "order" : ""}`}>
      <Person id={sender} note={type ? `${type}${sender === COORDINATOR || other ? ` ke ${name(e.meta!.to)}` : e.meta!.type === "result" || e.meta!.type === "answer" ? ` ke ${name(e.meta!.to)}` : ""}` : undefined} />
      <div className="body"><Long text={text} id={e.id} whole={!other && e.meta?.type !== "result"} />{e.meta?.images && <Sent images={e.meta.images} />}</div>
      {e.meta?.status && SENT[e.meta.status] && <small className="why">{SENT[e.meta.status]}</small>}
      {e.meta?.type === "result" && task && e.meta.artifacts.length > 0 && <Shots task={task} e={e} />}
    </div>
  );
}

/** Gambar yang ikut dikirim ke peran ini. */
export const Sent = ({ images }: { images: string[] }) => <div className="sentpics">{images.map((n, i) => <Shown key={n} shot={{ src: `/images/${n}`, name: n, alt: `Lampiran ${i + 1}` }} />)}</div>;

function Shots({ task, e }: { task: Task; e: TimelineEvent }) {
  if (!e.meta?.stage || !task.artifacts.some((a) => e.meta!.artifacts.includes(a.id) && a.kind !== "file")) return null;
  return <Evidence task={task} stage={e.meta.stage} attempt={e.meta.attempt ?? 1} onComment={() => {}} />;
}

function Long({ text, id, whole }: { text: string; id: number; whole: boolean }) {
  const [open, setOpen] = useState(whole || text.length < 1_400);
  if (open) return <Rich text={text} id={id} />;
  const cut = text.lastIndexOf("\n", 1_000);
  return <><Rich text={`${text.slice(0, cut > 300 ? cut : 1_000)}…`} id={id} /><button type="button" className="link" onClick={() => setOpen(true)}>Baca semua</button></>;
}

const MARK = { done: "✓", active: "●", todo: "○" };
export function Progress({ items }: { items: ProgressItem[] }) {
  return <ol className="plan" aria-label="Langkah yang dilaporin worker">{items.map((i, n) => <li key={n} className={i.status}><i aria-hidden="true">{MARK[i.status]}</i>{i.text}<span className="sr">{{ done: ", selesai", active: ", lagi dikerjain", todo: ", belum" }[i.status]}</span></li>)}</ol>;
}

const VERB: Record<string, string> = { Read: "Baca", Edit: "Ubah", Write: "Tulis", Grep: "Cari", Glob: "Daftar file" };
function pretty(raw: string) {
  const [tool = "", ...rest] = raw.split(" ");
  return VERB[tool] ? `${VERB[tool]} ${rest.join(" ").split("/").slice(-2).join("/")}` : /^\/bin\//.test(raw) ? "Jalanin command baca" : raw.slice(0, 90);
}

function Steps({ events, live }: { events: TimelineEvent[]; live: boolean }) {
  const last = events.at(-1)!;
  const edits = events.filter((e) => /^(Edit|Write) /.test(e.text)).length;
  return (
    <details className="behind">
      <summary>{events.length} langkah{edits > 0 && `, ${edits} ngubah file`}. {live ? "Sekarang" : "Terakhir"}: {pretty(last.text)}</summary>
      {events.map((e) => e.meta?.detail ? <details key={e.id} className="step"><summary>{e.text}</summary><pre tabIndex={0}>{e.meta.detail}</pre></details> : <p key={e.id} className="step">{e.text}</p>)}
    </details>
  );
}

function Ran({ id }: { id: string }) {
  const { s } = useApp();
  const known = s.runs.find((r) => r.id === id);
  const [old, setOld] = useState<typeof known>();
  useEffect(() => {
    if (!known) void load<NonNullable<typeof known>>(`runs/${id}`).then(setOld, () => {});
  }, [id, !known]);
  const r = known ?? old;
  return r ? <RunCard run={r} /> : null;
}

const ANSWERED: Record<string, string> = { done: "Diizinin", running: "Diizinin, lagi jalan", failed: "Diizinin, tapi aksinya gagal", denied: "Ditolak", cancelled: "Batal, task dihentiin", expired: "Hangus", unknown: "Hasilnya perlu dicek" };
/** Izin yang sama kayak di chat utama dan inbox, dibaca dari satu catatan. */
function PermitRow({ id }: { id: string }) {
  const { s, permit } = useApp();
  const open = s.actions.find((a) => a.id === id);
  const [old, setOld] = useState<Permission>();
  useEffect(() => {
    if (!open) void load<Permission>(`actions/${id}`).then(setOld, () => {});
  }, [id, !open]);
  const a = open ?? old;
  if (!a) return null;
  const wait = a.status === "pending" || a.status === "checking";
  return (
    <div className={`box permitrow ${wait ? "waiting" : ""}`}>
      <p><strong>{a.claim?.summary ?? a.tool}</strong></p>
      <div className="row"><small>{wait ? "Nunggu jawaban lu" : a.folder && a.status === "done" && a.result ? a.result.replace(/\.$/, "") : ANSWERED[a.status]}{a.folder && `, ${a.folder.files.length} file`}</small>{wait && <button type="button" className="primary" onClick={() => permit(a.id)}>Lihat izin</button>}</div>
    </div>
  );
}

const DONE: Record<string, string> = { note: "Dicatat buat task yang jalan.", scope: "Masuk antrean perubahan brief.", task: "Dijadiin task baru, nunggu brief dari ChatGPT.", pause: "Jeda diminta.", stop: "Dihentiin.", resume: "Dilanjutin.", talk: "Cuma obrolan." };
export function Choice({ event: e, threadId }: { event: TimelineEvent; threadId: string }) {
  const { s } = useApp();
  if (e.text.startsWith('{"intent":"next"')) return <NextCard event={e} threadId={threadId} />;
  const { intent, text, taskId, action } = JSON.parse(e.text) as { intent: string; text: string; taskId: string | null; action?: "resume" | "stop" };
  const task = s.tasks.find((t) => t.id === taskId);
  const pick = (what: string) => () => post(`threads/${threadId}/choose`, { eventId: e.id, what });
  if (e.meta?.detail) return <p className="note">{DONE[e.meta.detail]}</p>;
  const [title, about, buttons] = intent === "control"
    ? [`${action === "stop" ? "Hentikan" : "Lanjutkan"} "${text}"?`, "ChatGPT nerusin permintaan lu. Nggak ada yang berubah sebelum lu klik.", [[action!, action === "stop" ? "Hentikan" : "Lanjutkan"], ["talk", "Nggak jadi"]]] as const
    : intent === "stop"
    ? [`Mau diapain ${task?.title ?? "task ini"}?`, "Jeda nunggu langkah sekarang selesai. Hentikan langsung motong prosesnya.", [["pause", "Jeda dengan aman"], ["stop", "Hentikan sekarang"], ["talk", "Nggak jadi"]]] as const
    : ["Arahan ini buat apa?", task ? `Task yang jalan: ${task.title}. Worker nggak keganggu sebelum lu milih.` : "Lagi nggak ada task di peran ini.", [...(task ? [["note", "Catatan buat task ini"], ["scope", "Ubah scope task ini"]] as const : []), ["task", "Task baru"], ["talk", "Cuma ngobrol"]]] as const;
  return (
    <div className="box choice">
      <h3>{title}</h3><p>{about}</p>
      <div className="row">{buttons.map(([what, label]) => <Action key={what} run={pick(what)}>{label}</Action>)}</div>
    </div>
  );
}

/** Isi chat satu peran, dipisah per task. */
export function RoomFeed({ events, role, threadId }: { events: TimelineEvent[]; role: string; threadId: string }) {
  const { s, panel } = useApp();
  let before: string | null = null;
  const all = blocks(events);
  const last = all.findLast((b) => b.kind === "steps")?.key;
  return <>{all.map((b) => {
    const e = b.events[0]!;
    const id = s.tasks.some((t) => t.id === e.taskId) ? e.taskId : null;
    const task = id !== before ? s.tasks.find((t) => t.id === id) : undefined;
    before = id ?? before;
    return <Fragment key={b.key}>{task && <button type="button" className="divider" onClick={() => panel({ kind: "task", id: task.id })}>{task.title}</button>}<RoomEntry block={b} role={role} threadId={threadId} newest={b.key === last} /></Fragment>;
  })}</>;
}
