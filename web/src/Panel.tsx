import { useEffect, useMemo, useState } from "react";
import { type Action as Item, type Artifact, type Task, type Thread } from "../../shared.ts";
import { BriefMore, Tally } from "./Task.tsx";
import { DecisionCard } from "./Thread.tsx";
import { UsedMemory } from "./Memory.tsx";
import { Rich } from "./Rich.tsx";
import { Action, Mark, tint, useApp, when } from "./ui.tsx";
import { load, post, useEvents } from "./useStudio.ts";

const PLACEHOLDER = /^- Mood:\s*$/m;

/** Beda per baris. Cukup buat brief dan arah visual yang cuma puluhan sampai ratusan baris. */
function diff(a: string[], b: string[]): [" " | "+" | "-", string][] {
  const w = b.length + 1;
  const t = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
  const out: [" " | "+" | "-", string][] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) out.push([" ", a[i++]!]), j++;
    else if (j < b.length && (i >= a.length || t[i * w + j + 1]! > t[(i + 1) * w + j]!)) out.push(["+", b[j++]!]);
    else out.push(["-", a[i++]!]);
  }
  return out;
}

export function Diff({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => diff(before.trim().split("\n").slice(0, 2_000), after.trim().split("\n").slice(0, 2_000)).filter(([k, l]) => k !== " " || l.trim()), [before, after]);
  return (
    <div className="diff">
      {rows.map(([k, line], n) => (k === " " ? <p key={n}>{line}</p> : k === "+" ? <ins key={n}>{line || " "}</ins> : <del key={n}>{line || " "}</del>))}
    </div>
  );
}

/** Sumber gambar yang udah diizinin owner. */
function Access() {
  const { s } = useApp();
  const all = [...s.folders, ...s.hosts];
  return (
    <section>
      <h3>Sumber gambar yang diizinin</h3>
      {all.length ? <ul className="access">{all.map((f) => <li key={f}><span title={f}>{f.replace(/^\/Users\/[^/]+/, "~")}</span><Action run={() => post("pictures/revoke", { what: f })} label={`Cabut ${f}`}>Cabut</Action></li>)}</ul>
        : <p className="empty">Belum ada. Izinnya diminta waktu ada gambar dari folder atau situs baru.</p>}
    </section>
  );
}

export function ContextPanel({ thread, onImport }: { thread: Thread | undefined; onImport: () => void }) {
  const { s } = useApp();
  const here = s.decisions.filter((d) => d.status !== "released" && (d.project || d.threadId === thread?.id || (d.topic && d.topic === thread?.topic)));
  const p = s.visual.proposal;
  const empty = PLACEHOLDER.test(s.visual.text);
  return (
    <>
      <h2>Konteks {thread ? `buat ${thread.topic ?? thread.title}` : "proyek"}</h2>
      <p>Ini yang dibawa ke setiap peran. Nggak ada yang dianggap izin.</p>

      {thread && <UsedMemory threadId={thread.id} stamp={thread.updatedAt} />}

      {p && (
        <section className="box proposal">
          <h3>Usulan arah visual dari {p.from}</h3>
          <p>{p.reason}, {when(p.at)}</p>
          <Diff before={empty ? "" : s.visual.text} after={p.text} />
          <div className="row end">
            <Action run={() => post("visual/decide", { accept: false, at: p.at })}>Batalkan</Action>
            <Action className="primary" run={() => post("visual/decide", { accept: true, at: p.at })}>Pakai versi ini</Action>
          </div>
        </section>
      )}

      <section>
        <h3>Keputusan aktif</h3>
        {here.length ? here.map((d) => <DecisionCard key={d.id} d={d} />) : <p className="empty">Belum ada. Kunci dari pesan di obrolan, atau nanti otomatis kecatat waktu lu nerima hasil.</p>}
      </section>

      <section>
        <h3>Arah visual</h3>
        {empty
          ? <><p className="empty">Masih kosong. Minta ChatGPT nyusun, atau ambil dari chat lama.</p><button type="button" onClick={onImport}>Pilih percakapan lama</button></>
          : <details><summary>Lihat isinya</summary><Rich text={s.visual.text} /></details>}
        <Versions />
      </section>

      <Access />

      <section>
        <h3>Tim</h3>
        {s.roleError && <p className="problem">{s.roleError}</p>}
        <ul className="team">
          {s.roles.map((r) => (
            <li key={r.id} style={tint(r.color)}>
              <i className="dot" />
              <div><strong>{r.name}</strong> {r.title}<small>{r.via ? `Lewat ${r.via === "codex" ? "Codex" : "Claude"}. ` : ""}{r.status.state === "ready" ? `Terhubung, dicek ${when(r.status.at!)}` : r.status.state === "unavailable" ? `Belum terhubung. ${r.status.note}` : "Koneksinya belum dicek"}</small></div>
            </li>
          ))}
        </ul>
        {!s.simulation && <Action run={() => post("roles/check")}>Cek koneksi</Action>}
      </section>
    </>
  );
}

function Versions() {
  const { act } = useApp();
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => void load<string[]>("visual/versions").then(setNames, () => {}), []);
  if (!names.length) return null;
  return (
    <details>
      <summary>{names.length} versi lama</summary>
      {names.map((n) => (
        <div className="row" key={n}><span>{n.replace(/T(\d+)-(\d+).*/, ", $1.$2 UTC")}</span>
          <button type="button" onClick={() => act(async () => post("visual/propose", { text: (await load<{ text: string }>(`visual/version?name=${n}`)).text, from: "versi lama", reason: `Pulihin versi ${n.slice(0, 10)}` }))}>Bandingkan</button>
        </div>
      ))}
    </details>
  );
}

const STATUS: Record<Item["status"], string> = {
  pending: "nunggu lu", checking: "dicek ulang", running: "lagi jalan", done: "selesai", failed: "gagal", denied: "ditolak", cancelled: "dibatalkan", expired: "izin hangus", unknown: "nggak pasti",
};
const STAGE = { pending: "Belum jalan", running: "Lagi jalan", review: "Direview", done: "Selesai", held: "Ditahan", blocked: "Belum terhubung" };

export function TaskPanel({ task }: { task: Task }) {
  const { s } = useApp();
  const name = (id: string) => (id === "lu" ? "Owner" : id === "app" ? "Duo Studio" : (s.roles.find((r) => r.id === id)?.name ?? id));
  const files = [...task.artifacts].reverse();
  const usage = Object.entries(task.usage);
  return (
    <>
      <h2>{task.title}</h2>
      <p>Task {task.id}. <Tally task={task} /></p>
      <section>
        <h3>Tahap</h3>
        <ol className="stages">
          {task.stages.map((x) => <li key={x.id}><strong>{x.title}</strong> {name(x.role)}<small>{STAGE[x.status]}{x.attempt > 1 ? `, percobaan ${x.attempt}` : ""}</small></li>)}
        </ol>
        {!task.stages.length && <p className="empty">Rencananya lagi disusun.</p>}
      </section>
      <Fold title={`File dan media (${files.length})`}>
        {files.map((a) => <FileRow key={`${a.id}`} a={a} />)}
      </Fold>
      <Fold title={`Riwayat review (${task.reviews.length})`}>
        {[...task.reviews].reverse().map((r, i) => (
          <div key={i} className="past"><strong>{r.headline}</strong><small>{when(r.at)}, {r.stage}, percobaan {r.attempt}</small>
            {r.checks.map((c) => <p key={c.criterion}><Mark status={c.status} /> {task.brief?.criteria.find((x) => x.id === c.criterion)?.text ?? c.criterion}</p>)}
            {r.corrections.map((c, n) => <p key={n}>Koreksi ke {c.stage}: {c.instruction}</p>)}
          </div>
        ))}
      </Fold>
      {task.brief && <Fold title={`Brief v${task.briefVersion}`}><p>{task.brief.goal}</p><BriefMore brief={task.brief} /></Fold>}
      <Fold title="Yang dikirim ke tiap peran"><Handoffs id={task.id} stamp={task.updatedAt} /></Fold>
      <Fold title="Izin dan aksi"><Actions id={task.id} stamp={task.updatedAt} name={name} /></Fold>
      <Fold title="Jejak lengkap"><Log id={task.id} name={name} /></Fold>
      <Fold title="Pemakaian">
        {usage.map(([k, u]) => <p key={k}>{name(k.split(":")[0]!)}, {k.split(":")[1]}: {u.input.toLocaleString("id-ID")} token masuk, {u.output.toLocaleString("id-ID")} keluar{u.cost !== null && `, setara $${u.cost.toFixed(2)}`}</p>)}
        <p className="empty">{usage.length ? "Angka dari provider. Nilai dolar itu perkiraan harga API, bukan tagihan langganan." : "Belum ada data dari provider."}</p>
      </Fold>
    </>
  );
}

function Fold({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={(e) => e.target === e.currentTarget && setOpen(e.currentTarget.open)}><summary>{title}</summary>{open && children}</details>;
}

function FileRow({ a }: { a: Artifact }) {
  const text = <>{a.name}<small>{a.stage}, percobaan {a.attempt}, {(a.size / 1024).toLocaleString("id-ID", { maximumFractionDigits: 0 })} KB, sha256 {a.hash.slice(0, 12)}</small></>;
  return a.kind === "image" ? <a className="file" href={`/media/${a.media}`} target="_blank" rel="noreferrer">{text}</a> : <p className="file">{text}</p>;
}

function Handoffs({ id, stamp }: { id: string; stamp: number }) {
  const [items, set] = useState<{ name: string; text: string }[] | null>(null);
  useEffect(() => void load<{ name: string; text: string }[]>(`tasks/${id}/handoffs`).then(set, () => set([])), [id, stamp]);
  if (!items?.length) return <p className="empty">Belum ada paket yang dikirim.</p>;
  return <>{items.map((h) => <Fold key={h.name} title={h.name}><Rich text={h.text} /></Fold>)}</>;
}

function Actions({ id, stamp, name }: { id: string; stamp: number; name: (id: string) => string }) {
  const { s } = useApp();
  const [items, set] = useState<Item[] | null>(null);
  useEffect(() => void load<Item[]>(`tasks/${id}/actions`).then(set, () => set([])), [id, stamp, s.actions.length]);
  if (!items?.length) return <p className="empty">Belum ada aksi yang minta izin.</p>;
  return <>{items.map((a) => <div key={a.id} className="past"><strong>{a.claim?.summary ?? a.tool}</strong><small>{name(a.role)}, {STATUS[a.status]}, {when(a.createdAt)}{a.target ? `, ${a.target.label}` : ""}</small>{a.result && <pre>{a.result.slice(0, 1_500)}</pre>}</div>)}</>;
}

function Log({ id, name }: { id: string; name: (id: string) => string }) {
  const events = useEvents("tasks", id);
  const [q, setQ] = useState("");
  const shown = events?.filter((e) => e.kind !== "image" && e.text.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="log">
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Cari di jejak" placeholder="Cari di jejak" />
      {shown?.slice(-400).map((e) => <p key={e.id} className={e.kind}><b>{name(e.lane)}</b> {e.kind === "brief" || e.kind === "review" ? `${e.kind}: ${e.text.slice(0, 600)}` : e.text}</p>)}
      {shown && shown.length > 400 && <p className="empty">Nampilin 400 terakhir dari {shown.length}. Pakai pencarian buat yang lebih lama.</p>}
    </div>
  );
}
