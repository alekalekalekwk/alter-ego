import { type MouseEvent, useState } from "react";
import { type Need, NEED_GROUP, type NeedGroup, needs, RUNNING, stateLabel, type Task } from "../../shared.ts";
import { Icon } from "./icons.tsx";
import { Evidence } from "./Media.tsx";
import { Revise, verdict } from "./Task.tsx";
import { Avatar } from "./Team.tsx";
import { Action, Dialog, type Item, Menu, useApp, when } from "./ui.tsx";
import { post } from "./useStudio.ts";

/** Semua yang masih nunggu owner. Isinya dihitung dari kondisi sekarang, jadi yang udah beres hilang sendiri. */
export function Inbox({ onClose }: { onClose: () => void }) {
  const { s, go } = useApp();
  const all = needs(s);
  const old = s.tasks.filter((t) => t.archivedAt);
  const [popup, setPopup] = useState<{ items: Item[]; x: number; y: number; n: number } | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const cancel = s.tasks.find((t) => t.id === gone);
  const visit = (id: string) => (onClose(), go(id));
  return (
    <Dialog title="Butuh keputusan" className="inbox" onClose={onClose}>
      <h2>Butuh keputusan</h2>
      {!all.length && <p className="empty">Nggak ada yang nunggu lu.</p>}
      {(Object.keys(NEED_GROUP) as NeedGroup[]).map((g) => {
        const mine = all.filter((n) => n.group === g).sort((a, b) => a.at - b.at);
        return mine.length > 0 && (
          <section key={g}>
            <h3>{NEED_GROUP[g]}, {mine.length}</h3>
            <ul>{mine.map((n) => <Card key={n.key} n={n} visit={visit} onCancel={() => setGone(n.taskId)} onMenu={(items, x, y) => setPopup({ items, x, y, n: Date.now() })} />)}</ul>
          </section>
        );
      })}
      {old.length > 0 && (
        <details>
          <summary>Arsip, {old.length} task</summary>
          <p className="note">Yang diarsipin belum disetujui dan belum dibatalin. Statusnya tetap.</p>
          <ul>{old.map((t) => <li key={t.id} className="row"><p><strong>{t.title}</strong><small>{stateLabel(t, s)}, diarsipin {when(t.archivedAt!)}</small></p><button type="button" onClick={() => visit(t.id)}>Buka task</button><Action run={() => post(`tasks/${t.id}/archive`, { on: false })}>Balikin</Action></li>)}</ul>
        </details>
      )}
      {popup && <Menu key={popup.n} {...popup} onClose={() => setPopup((p) => (p === popup ? null : p))} />}
      {cancel && <Cancel task={cancel} onClose={() => setGone(null)} />}
    </Dialog>
  );
}

export function Cancel({ task, onClose }: { task: Task; onClose: () => void }) {
  return (
    <Dialog title="Batalkan task" onClose={onClose}>
      <h2>Batalkan "{task.title}"?</h2>
      <p>Hasil, bukti, dan catatannya tetap disimpan. Nanti masih bisa dilanjutin sebagai task baru.</p>
      <div className="row end"><button type="button" onClick={onClose}>Nggak jadi</button><Action className="danger" run={() => post(`tasks/${task.id}/cancel`).then(onClose)}>Batalkan task</Action></div>
    </Dialog>
  );
}

function Card({ n, visit, onCancel, onMenu }: { n: Need; visit: (id: string) => void; onCancel: () => void; onMenu: (items: Item[], x: number, y: number) => void }) {
  const { s, permit, view, notice, open } = useApp();
  const [look, setLook] = useState(false);
  const [revising, setRevising] = useState(false);
  const task = s.tasks.find((t) => t.id === n.taskId)!;
  const role = s.roles.find((r) => r.id === n.role);
  const last = task.reviews.at(-1);
  const made = n.group === "result" && last ? task.artifacts.filter((a) => a.stage === last.stage && a.attempt === last.attempt && a.kind !== "file") : [];
  const pics = made.filter((a) => a.kind === "image");
  const rest = made.find((a) => a.kind !== "image");
  const still = !RUNNING.includes(task.state) && s.activeTaskId !== task.id;
  const items: Item[] = [
    { label: "Buka percakapan asal", run: async () => (visit(task.id), open(task.threadId)) },
    ...(still && task.state !== "reconcile" ? [
      { label: "Arsipkan", run: async () => (await post(`tasks/${task.id}/archive`, { on: true }), notice(`"${task.title}" diarsipin. Belum disetujui dan belum dibatalin.`, () => post(`tasks/${task.id}/archive`, { on: false }))) },
      { label: "Batalkan task", danger: true, run: async () => onCancel() },
    ] : []),
  ];
  const v = n.group === "result" ? verdict(task) : null;
  return (
    <li className="need">
      <header>
        <Avatar id={n.role} />
        <div><strong>{task.title}</strong><small>{role?.name ?? n.role}, {n.kind.replace(/^[A-Z]/, (c) => c.toLowerCase())}</small></div>
        <time dateTime={new Date(n.at).toISOString()}>{when(n.at)}</time>
      </header>
      {n.why && <p>{n.why.length > 260 ? `${n.why.slice(0, 260)}…` : n.why}</p>}
      {pics.length > 0 && !look && <div className="peek">{pics.slice(0, 3).map((a, i) => <button key={a.id} type="button" aria-label={`Perbesar ${a.name}`} onClick={() => view(pics.map((p) => ({ src: `/media/${p.media}`, name: p.name.split("/").at(-1)! })), i)}><img src={`/media/${a.media}`} alt="" /></button>)}</div>}
      {look && last && <Evidence task={task} stage={last.stage} attempt={last.attempt} onComment={() => setRevising(true)} />}
      <div className="row">
        {n.actionId && <button type="button" className="primary" onClick={() => permit(n.actionId!)}>Lihat izin</button>}
        {n.group === "brief" && <Action className="primary" run={() => post(`tasks/${task.id}/approve`, { version: task.briefVersion })}>Setujui brief</Action>}
        {v && <Action className={v.bare ? "" : "primary"} run={() => post(`tasks/${task.id}/accept`, { kind: v.kind })}>{v.cta}</Action>}
        {n.group === "technical" && task.state !== "reconcile" && <Action className="primary" run={() => post(`tasks/${task.id}/resume`)}>{task.state === "stopped" ? "Lanjutkan" : "Coba lagi"}</Action>}
        {(n.group === "brief" || v) && <button type="button" onClick={() => setRevising(true)}>Minta revisi</button>}
        {rest && <button type="button" aria-expanded={look} onClick={() => setLook(!look)}>{look ? "Tutup preview" : rest.kind === "model" ? "Preview model" : "Preview hasil"}</button>}
        <button type="button" className={task.state === "reconcile" ? "primary" : ""} onClick={() => visit(task.id)}>{task.state === "reconcile" ? "Cek aksinya" : "Buka task"}</button>
        <button type="button" className="iconbtn" aria-label={`Aksi lain buat ${task.title}`} aria-haspopup="menu" onClick={(e: MouseEvent<HTMLButtonElement>) => {
          const b = e.currentTarget.getBoundingClientRect();
          onMenu(items, b.left, b.bottom + 4);
        }}><Icon name="dots" /></button>
      </div>
      {v && <small>{v.effect}</small>}
      {revising && <Revise task={task} onClose={() => setRevising(false)} />}
    </li>
  );
}
