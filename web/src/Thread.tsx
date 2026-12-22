import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { COORDINATOR, type Decision, type Thread as Topic, type TimelineEvent } from "../../shared.ts";
import { DropZone } from "./Attach.tsx";
import { Composer, quote } from "./Composer.tsx";
import { Icon } from "./icons.tsx";
import { Choice, RoomFeed, RoomHead, Sent } from "./Room.tsx";
import { Shown } from "./Lightbox.tsx";
import { Rich } from "./Rich.tsx";
import { Decide, Revise, TaskBlock, TaskLine } from "./Task.tsx";
import { Action, Copy, Person, useApp, when } from "./ui.tsx";
import { older, post, useEvents, usePartial } from "./useStudio.ts";

const BUSY = ["done", "cancelled"];

/** Langkah di balik layar yang berurutan digabung jadi satu baris. */
function group(events: TimelineEvent[]) {
  const out: TimelineEvent[][] = [];
  const quiet = (e: TimelineEvent) => e.kind === "tool" || e.kind === "internal";
  for (const e of events) {
    const last = out.at(-1);
    // Gambar yang dikirim barengan tampil jadi satu kelompok.
    if (last && ((quiet(e) && quiet(last[0]!)) || (e.kind === "image" && last[0]!.kind === "image" && last[0]!.lane === e.lane))) last.push(e);
    else out.push([e]);
  }
  return out;
}

export function Thread({ thread, online, goal }: { thread: Topic; online: boolean; goal: { id: string; n: number } | null }) {
  const { s, open, permit: showPermit, panel } = useApp();
  const own = thread.role;
  const events = useEvents("threads", thread.id, online, own);
  const tasks = own ? [] : s.tasks.filter((t) => t.threadId === thread.id);
  const [picked, setPicked] = useState<string | null>(null);
  // Satu obrolan bisa punya beberapa task. Yang dipilih owner menang, sisanya baru yang paling baru dan masih kebuka.
  const usual = tasks.find((t) => !BUSY.includes(t.state) && !t.archivedAt);
  const focus = tasks.find((t) => t.id === picked) ?? usual;
  useEffect(() => {
    if (goal && tasks.some((t) => t.id === goal.id)) setPicked(goal.id);
  }, [goal?.n, tasks.some((t) => t.id === goal?.id)]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [revising, setRevising] = useState(false);
  const permits = s.actions.filter((a) => (own ? a.role === own : a.threadId === thread.id) && (a.status === "pending" || a.status === "checking"));
  const permit = permits[0];
  const unsure = s.actions.filter((a) => a.taskId === focus?.id && a.status === "unknown");
  const decide = focus && (["brief_ready", "result_ready", "reconcile", "failed", "stopped", "cancelled"].includes(focus.state) || (focus.state === "held" && focus.stages.some((x) => x.status === "blocked")));

  // Keputusan baru selalu muncul lagi, walau sebelumnya owner lagi nanya-nanya.
  const stamp = `${focus?.id}:${focus?.state}:${focus?.briefVersion}`;
  useEffect(() => setAsking(false), [stamp]);
  useEffect(() => {
    const fn = (e: Event) => (e as CustomEvent).detail === focus?.id && setRevising(true);
    addEventListener("duo-revise", fn);
    return () => removeEventListener("duo-revise", fn);
  }, [focus?.id]);

  // Kebaca kalau chat ini kebuka dan jendelanya lagi dilihat.
  const unread = own ? (s.team[own]?.unread ?? 0) : (s.unread[thread.id] ?? 0);
  useEffect(() => {
    if (!unread || thread.deletedAt) return;
    const read = () => document.hasFocus() && void post(`threads/${thread.id}/seen`).catch(() => {});
    read();
    addEventListener("focus", read);
    return () => removeEventListener("focus", read);
  }, [unread, thread.id]);

  const talking = s.chats.find((c) => c.threadId === thread.id);
  const here = !!talking;
  const writing = usePartial(thread.id, here);
  /** Cuma pesan terakhir yang bisa dijawab ulang, termasuk kalau jawabannya tadi dihentiin. */
  const last = events?.findLast((e) => e.kind === "message" && e.lane !== "app")?.id;

  const box = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLDivElement>(null);
  const [below, setBelow] = useState(false);
  const [away, setAway] = useState(false);
  const pinned = useRef(true);
  const placed = useRef(false);
  const top = useRef(0);
  const toEnd = () => {
    const el = box.current!;
    // Kalau ada keputusan, mulai dari judulnya, bukan dari ujung bawah.
    if (decide && mark.current) el.scrollTop = Math.max(0, mark.current.offsetTop - 12);
    else el.scrollTop = el.scrollHeight;
    pinned.current = true;
    setBelow(false);
  };
  useLayoutEffect(() => {
    if (!events) return;
    const mine = events.at(-1)?.lane === "lu";
    if (!placed.current || pinned.current || mine) toEnd();
    else setBelow(true);
    placed.current = true;
  }, [events?.length, stamp]);
  // Viewer dan gambar sering baru punya tinggi belakangan. Selama owner belum nge-scroll sendiri, posisinya ikut dirapiin.
  const end = useRef(toEnd);
  end.current = toEnd;
  useEffect(() => {
    const watch = new ResizeObserver(() => pinned.current && placed.current && end.current());
    watch.observe(box.current!.firstElementChild!);
    return () => watch.disconnect();
  }, []);
  const onScroll = () => {
    const el = box.current!;
    const goal = decide && mark.current ? Math.min(mark.current.offsetTop - 12, el.scrollHeight - el.clientHeight) : el.scrollHeight - el.clientHeight;
    setAway(el.scrollHeight - el.clientHeight - el.scrollTop > 300 && Math.abs(goal - el.scrollTop) > 300);
    // Isi yang nambah juga micu scroll. Posisinya cuma dilepas kalau owner beneran geser ke atas.
    const near = Math.abs(goal - el.scrollTop) < (decide ? 12 : 90);
    pinned.current = near || (pinned.current && el.scrollTop >= top.current - 4);
    top.current = el.scrollTop;
    if (pinned.current) setBelow(false);
  };

  return (
    <>
      {own && <RoomHead role={own} />}
      <div className="scroll" ref={box} onScroll={onScroll}>
        <article>
          {!events && <p className="empty">Memuat obrolan…</p>}
          {own && events && events.length >= 400 && <Action className="disclose" run={() => older(thread.id, events[0]!.id)}>Muat yang lebih lama</Action>}
          {own && events && <RoomFeed events={events} role={own} threadId={thread.id} />}
          {own && events && !events.length && <p className="empty">Belum ada pekerjaan atau obrolan di sini. Tugas dari ChatGPT bakal muncul di chat ini.</p>}
          {!own && events && group(events).map((g, i, all) => {
            const e = g[0]!;
            if (e.kind === "task") {
              const t = tasks.find((x) => x.id === e.text);
              if (!t || t === focus) return null;
              return expanded === t.id ? <TaskBlock key={e.id} task={t} /> : <TaskLine key={e.id} task={t} onOpen={() => (t.state === "done" ? setExpanded(t.id) : setPicked(t.id))} />;
            }
            const prev = all[i - 1]?.at(-1);
            return <Entry key={e.id} last={e.id === last} events={g} same={prev?.lane === e.lane && ["message", "image"].includes(prev.kind)} thread={thread} onBranch={open} />;
          })}
          {here && (
            <div className="thinking">
              <Person id={talking!.lane} note={writing ? "lagi nulis" : own || talking!.lane === COORDINATOR ? "lagi mikir" : "lagi bantu ChatGPT ngejawab"} />
              {/* Alamat gambar yang baru ketulis separuh nggak usah kelihatan. */}
              {writing && <div className="body"><Rich text={writing.replace(/!\[[^\]\n]*(\]\([^)\n]*)?$/, "")} /></div>}
            </div>
          )}
          <div ref={mark} />
          {focus && focus !== usual && <button type="button" className="disclose" onClick={() => setPicked(null)}>{usual ? `Balik ke "${usual.title}"` : "Tutup task ini"}</button>}
          {focus && <TaskBlock key={focus.id} task={focus} />}
          {!own && tasks.length > 0 && <button type="button" className="disclose" onClick={() => panel({ kind: "coord", id: thread.id })}>Tampilkan riwayat koordinasi</button>}
        </article>
      </div>
      {!thread.deletedAt && <DropZone k={thread.id} onDrop={() => decide && setAsking(true)} />}
      <footer>
        {(below || away) && <button type="button" className="newer" aria-label="Ke paling bawah" onClick={toEnd}>{below && "Hasil baru"}<Icon name="down" /></button>}
        {permit && !own && (
          <section className="decide permitbar" aria-label="Izin yang nunggu">
            <h2>{s.roles.find((r) => r.id === permit.role)?.name} nunggu izin{permits.length > 1 && `, ${permits.length} permintaan`}</h2>
            <div className="row"><p>{permit.claim?.summary ?? permit.tool}</p><button type="button" className="primary" onClick={() => showPermit(permit.id)}>Lihat izin</button></div>
          </section>
        )}
        {thread.deletedAt ? (
          <section className="decide">
            <h2>Obrolan ini ada di Sampah</h2>
            <div className="row"><p>Pulihkan dulu kalau mau lanjut ngobrol. Task-nya nggak ikut kehapus.</p><Action className="primary" run={() => post(`threads/${thread.id}`, { deleted: false })}>Pulihkan</Action></div>
          </section>
        ) : null}
        {decide && !asking && !permit ? <Decide task={focus} unsure={unsure} onAsk={() => setAsking(true)} /> : (
          <>
            {decide && !thread.deletedAt && <button type="button" className="back" onClick={() => setAsking(false)}>Balik ke keputusan</button>}
            {!thread.deletedAt && <Composer key={thread.id} threadId={thread.id} focus={asking} />}
          </>
        )}
      </footer>
      {revising && focus && <Revise task={focus} onClose={() => setRevising(false)} />}
    </>
  );
}

function Entry({ events, same, last, thread, onBranch }: { events: TimelineEvent[]; same: boolean; last: boolean; thread: Topic; onBranch: (id: string) => void }) {
  const { s, panel, act, menu } = useApp();
  const [editing, setEditing] = useState(false);
  const e = events[0]!;
  const name = (id: string) => s.roles.find((r) => r.id === id)?.name ?? id;
  if (e.kind === "tool" || e.kind === "internal") {
    const asked = [...new Set(events.filter((x) => x.kind === "internal" && x.lane !== COORDINATOR).map((x) => name(x.lane)))];
    const steps = events.filter((x) => x.kind === "tool").length;
    return (
      <details className="behind">
        <summary>{[asked.length && `ChatGPT nanya ${asked.join(" dan ")}`, steps && `${steps} langkah baca`].filter(Boolean).join(", ") || "Di balik layar"}</summary>
        {events.map((x) => (x.kind === "tool" ? <p key={x.id} className="step">{x.text}</p> : <div key={x.id}><Person id={x.lane} /><Rich text={x.text} id={x.id} />{x.meta?.images && <Sent images={x.meta.images} />}</div>))}
      </details>
    );
  }
  if (e.kind === "intent") return <Choice event={e} threadId={thread.id} />;
  if (e.kind === "status") return <div className="statusnote"><small>Dari catatan app, tanpa manggil AI</small><Rich text={e.text} id={e.id} /></div>;
  if (e.lane === "app") return e.kind === "error" ? <p className="problem" role="alert">{e.text}</p> : <p className="note">{e.text}</p>;
  if (e.kind === "decision") {
    const d = s.decisions.find((x) => x.id === e.text);
    return d ? <DecisionCard d={d} /> : null;
  }
  if (e.kind === "art_direction") {
    return (
      <div className="box">
        <h3>Usulan arah visual</h3>
        <p>Isinya belum dipakai. Bandingin dulu sama yang sekarang.</p>
        <button type="button" onClick={async () => {
          if (await act(() => post("visual/propose", { text: e.text, from: name(e.lane), reason: `Dari obrolan "${thread.title}"` }))) panel({ kind: "context" });
        }}>Lihat perubahan</button>
      </div>
    );
  }
  const text = e.kind === "proposal" ? (JSON.parse(e.text) as { request: string }).request : e.text;
  const mine = e.lane === "lu";
  if (editing) return <Rewrite text={text} onCancel={() => setEditing(false)} onSend={async (t) => onBranch((await post<{ threadId: string }>(`threads/${thread.id}/edit`, { eventId: e.id, text: t })).threadId)} />;
  const more = [
    { label: "Jadikan task", run: () => post(`threads/${thread.id}/task`, { eventId: e.id }) },
    { label: "Kunci keputusan", run: () => post("decisions", { threadId: thread.id, text: text.slice(0, 2000), project: false, source: `Pesan ${mine ? "owner" : name(e.lane)}` }) },
    { label: "Cabangkan dari sini", run: async () => onBranch((await post<{ threadId: string }>(`threads/${thread.id}/branch`, { eventId: e.id })).threadId) },
  ];
  return (
    <div className={`entry ${mine ? "mine" : ""} ${same ? "same" : ""}`}>
      {!mine && !same && <Person id={e.lane} />}
      <div className="body">
        {e.kind === "image" ? <div className={events.length > 1 ? "multi" : ""}>{events.map((x, i) => <Shown key={x.id} shot={{ src: `/images/${x.text}`, name: events.length > 1 ? `Gambar ${i + 1}` : x.text, alt: `Gambar${events.length > 1 ? ` ${i + 1}` : ""} dari ${mine ? "owner" : name(e.lane)}`, reveal: { path: "image", data: { image: x.text } } }} />)}</div> : <Rich text={text} id={e.id} />}
      </div>
      {e.kind !== "image" && (
        <div className="acts">
          <Copy icon text={() => text}>Salin pesan</Copy>
          {mine && e.kind === "message" && <button type="button" aria-label="Ubah pesan" title="Ubah pesan" disabled={s.chats.some((c) => c.threadId === thread.id)} onClick={() => setEditing(true)}><Icon name="edit" /></button>}
          {last && !s.chats.some((c) => c.threadId === thread.id) && <Action label="Jawab ulang" run={() => post(`threads/${thread.id}/retry`)}><Icon name="retry" /></Action>}
          <button type="button" aria-label="Balas" title="Balas" onClick={() => quote(thread.id, text)}><Icon name="reply" /></button>
          <button type="button" aria-label="Aksi lain" title="Aksi lain" aria-haspopup="menu" onClick={(ev) => {
            const b = ev.currentTarget.getBoundingClientRect();
            menu(more, b.left, b.bottom + 4);
          }}><Icon name="dots" /></button>
        </div>
      )}
    </div>
  );
}

function Rewrite({ text, onCancel, onSend }: { text: string; onCancel: () => void; onSend: (text: string) => Promise<unknown> }) {
  const [value, setValue] = useState(text);
  return (
    <div className="entry mine rewrite">
      <textarea autoFocus aria-label="Ubah pesan" rows={Math.min(12, Math.max(3, text.split("\n").length + 1))} value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Escape" && onCancel()} />
      <div className="row end">
        <small>Dikirim di cabang baru. Obrolan ini nggak berubah.</small>
        <button type="button" onClick={onCancel}>Batal</button>
        <Action className="primary" disabled={!value.trim() || value.trim() === text.trim()} run={() => onSend(value)}>Kirim di cabang</Action>
      </div>
    </div>
  );
}

export function DecisionCard({ d }: { d: Decision }) {
  const set = (status: "locked" | "released") => () => post(`decisions/${d.id}`, { status });
  return (
    <div className={`box decision ${d.status}`}>
      <h3>{d.status === "proposed" ? "Kunci keputusan ini?" : d.status === "locked" ? "Keputusan dikunci" : "Keputusan dilepas"}</h3>
      <p>{d.text}</p>
      <div className="row">
        <small>{d.source}, {when(d.decidedAt ?? d.at)}, {d.project ? "buat semua topik" : `buat ${d.topic ?? "obrolan ini"}`}{d.replaces && d.status === "proposed" && ". Bakal gantiin keputusan lama"}{d.replacedBy && ". Udah diganti"}{d.reason && `. Alasan: ${d.reason}`}</small>
        {d.status !== "released" && <Action run={set("released")}>{d.status === "proposed" ? "Abaikan" : "Lepas"}</Action>}
        {d.status !== "locked" && <Action run={set("locked")}>Kunci</Action>}
      </div>
    </div>
  );
}

