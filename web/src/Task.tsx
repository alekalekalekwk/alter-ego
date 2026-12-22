import { useState } from "react";
import Markdown from "react-markdown";
import {
  type Action as Act_, bestReview, type Brief, COORDINATOR, type Criterion, type EvidenceKind, RUNNING, type Stage, STATE_LABEL, tally, type Task,
} from "../../shared.ts";
import { Evidence } from "./Media.tsx";
import { Diff } from "./Panel.tsx";
import { Action, Dialog, List, Mark, Person, useApp } from "./ui.tsx";
import { post } from "./useStudio.ts";

const PROOF: Record<EvidenceKind, string> = { file: "isi file", visual: "gambar", motion: "rekaman gerak", audio: "didengar", runtime: "sesi Play", human: "dinilai pemain" };
/** Komentar dari video yang belum dikirim sebagai revisi. */
const notes = new Map<string, string>();

const at = (t: Task) => (t.state === "stopped" || t.state === "failed" || t.state === "reconcile" ? t.resumeState : t.state);
export const current = (t: Task): Stage | undefined => t.stages.find((s) => s.status === "running" || s.status === "review") ?? t.stages.find((s) => s.status === "pending");

export function Tally({ task }: { task: Task }) {
  const n = tally(task);
  if (!n.total) return null;
  return <>{[n.pass && `${n.pass} lulus`, n.fail && `${n.fail} gagal`, n.untested && `${n.untested} belum diuji`].filter(Boolean).join(", ")}</>;
}

/** Kesimpulan dihitung app dari status kriteria, bukan dari kata-kata AI. */
function outcome(t: Task): { text: string; tone: string } {
  const n = tally(t);
  if (n.fail) return { text: "Ada yang gagal", tone: "fail" };
  if (n.untested) return { text: n.pass ? "Sebagian belum diuji" : "Belum dinilai per kriteria", tone: "untested" };
  return { text: "Semua kriteria lulus", tone: "pass" };
}

export function TaskLine({ task, onOpen }: { task: Task; onOpen: () => void }) {
  return (
    <button type="button" className={`taskline ${task.state}`} onClick={onOpen}>
      <strong>{task.title}</strong><span>{STATE_LABEL[task.state]}{task.brief && <>, <Tally task={task} /></>}</span>
    </button>
  );
}

export function TaskBlock({ task }: { task: Task }) {
  const { s, panel } = useApp();
  const stage = current(task);
  const n = task.stages.findIndex((x) => x.id === stage?.id) + 1;
  const showBrief = task.state === "brief_ready";
  const showResult = !showBrief && task.reviews.some((r) => !r.stage.includes("/")) && (["result_ready", "held", "done"].includes(task.state));
  const who = at(task) === "working" && stage ? stage.role : COORDINATOR;
  const role = s.roles.find((r) => r.id === who);
  const waiting = s.queue.includes(task.id) && s.activeTaskId !== task.id;
  const active = s.tasks.find((t) => t.id === s.activeTaskId);
  return (
    <section className="task" aria-label={task.title}>
      <div className="crumbs">
        <span className={`state ${task.state}`}><i className="dot" />{waiting ? "Antre" : STATE_LABEL[task.state]}</span>
        {task.briefVersion > 0 && <span>Brief v{task.briefVersion}</span>}
        {stage && !showBrief && <span>{stage.title}{stage.attempt > 1 ? `, percobaan ${stage.attempt}` : ""}</span>}
        <button type="button" className="link" onClick={() => panel({ kind: "task", id: task.id })}>Detail</button>
      </div>
      <h1>{task.title}</h1>
      {RUNNING.includes(task.state) && (
        <div className="progress" role="status">
          <p>
            {waiting ? (active ? `Nunggu "${active.title}" selesai. Cuma satu tahap yang jalan di satu waktu.` : "Nunggu giliran.")
              : task.state === "briefing" ? "ChatGPT lagi nyusun brief dan ngebagi tahapnya."
              : task.state === "reviewing" ? `ChatGPT lagi ngecek hasil ${stage?.title ?? "tahap terakhir"}.`
              : s.actions.some((a) => a.taskId === task.id && a.status === "pending") ? `${role?.name ?? who} nunggu izin lu buat ${stage?.title}.`
              : `${role?.name ?? who} lagi ngerjain ${stage?.title}. Tahap ${n} dari ${task.stages.length}.`}
          </p>
          {task.stages.length > 1 && <Steps task={task} />}
          <div className="row">
            <Action run={() => post(`tasks/${task.id}/pause`, { on: !task.pauseNext })}>{task.pauseNext ? "Batal jeda" : "Jeda setelah tahap ini"}</Action>
            <Action run={() => post(`tasks/${task.id}/stop`)}>Hentikan sekarang</Action>
          </div>
        </div>
      )}
      {showBrief && <BriefView task={task} />}
      {showResult && <Result task={task} />}
      {task.error && <p className="problem">{task.error}</p>}
      {task.state === "held" && task.decision && <Held task={task} />}
    </section>
  );
}

const Steps = ({ task }: { task: Task }) => (
  <ol className="steps">
    {task.stages.map((x) => <li key={x.id} className={x.status} aria-current={x.status === "running" || x.status === "review" ? "step" : undefined}>{x.title}</li>)}
  </ol>
);

function BriefView({ task }: { task: Task }) {
  const { s } = useApp();
  const b = task.brief!;
  const old = task.briefs.at(-2);
  const name = (id: string) => s.roles.find((r) => r.id === id)?.name ?? id;
  const off = b.stages.filter((x) => s.roles.find((r) => r.id === x.role)?.status.state === "unavailable");
  return (
    <>
      <Person id={COORDINATOR} />
      <p className="lead">{b.goal}</p>
      <div className="box brief">
        <h3>Yang dikerjakan</h3>
        <ol>{b.stages.map((x) => <li key={x.id}><strong>{name(x.role)}</strong> {x.title}</li>)}</ol>
        <h3>Kriteria selesai</h3>
        <ul>{b.criteria.map((c) => <li key={c.id}>{c.text} <span>{PROOF[c.evidence]}{c.required ? "" : ", opsional"}</span></li>)}</ul>
        {b.limits.length > 0 && <><h3>Tetap sama</h3><List items={b.limits} /></>}
      </div>
      {off.length > 0 && <p className="problem">{[...new Set(off.map((x) => name(x.role)))].join(", ")} belum terhubung. Tahapnya bakal ditahan, dan app nyiapin paket serah terima.</p>}
      <details><summary>Lingkup, risiko, dan detail teknis</summary><BriefMore brief={b} /></details>
      {old && <details><summary>Beda dari v{old.version}</summary><Diff before={plain(old.brief)} after={plain(b)} /></details>}
    </>
  );
}

export function BriefMore({ brief: b }: { brief: Brief }) {
  return (
    <div className="more">
      {b.scope.length > 0 && <><h3>Lingkup</h3><List items={b.scope} /></>}
      {b.risks.length > 0 && <><h3>Risiko</h3><List items={b.risks} /></>}
      {b.visual_direction && <><h3>Arah visual</h3><Markdown>{b.visual_direction}</Markdown></>}
      {b.technical_notes && <><h3>Catatan teknis</h3><Markdown>{b.technical_notes}</Markdown></>}
      {b.references.length > 0 && <><h3>Acuan</h3><List items={b.references} /></>}
    </div>
  );
}

const plain = (b: Brief) => [
  b.title, b.goal, ...b.scope.map((x) => `Lingkup: ${x}`), ...b.limits.map((x) => `Batasan: ${x}`), ...b.risks.map((x) => `Risiko: ${x}`),
  ...b.stages.map((x) => `Tahap ${x.title} (${x.role}): ${x.instructions}`), ...b.criteria.map((c) => `Kriteria: ${c.text} (${PROOF[c.evidence]})`), b.visual_direction, b.technical_notes,
].join("\n");

function Result({ task }: { task: Task }) {
  const { panel } = useApp();
  const mine = task.reviews.filter((r) => !r.stage.includes("/"));
  const last = mine.at(-1)!;
  const best = bestReview({ reviews: mine }) ?? last;
  const [seen, setSeen] = useState<number | null>(null);
  const versions = [...new Set(mine.filter((r) => r.stage === last.stage).map((r) => r.attempt))];
  const attempt = seen ?? best.attempt;
  const shown = mine.findLast((r) => r.stage === last.stage && r.attempt === attempt) ?? last;
  const o = outcome(task);
  return (
    <>
      <Evidence key={`${last.stage}-${attempt}`} task={task} stage={last.stage} attempt={attempt} onComment={(text) => {
        notes.set(task.id, [notes.get(task.id), text].filter(Boolean).join("\n"));
        dispatchEvent(new CustomEvent("duo-revise", { detail: task.id }));
      }} />
      {versions.length > 1 && (
        <div className="tabs versions">
          {versions.map((v) => <button key={v} type="button" aria-pressed={v === attempt} onClick={() => setSeen(v)}>Versi {v}</button>)}
          <span>{best.attempt === last.attempt ? `Versi ${best.attempt} paling banyak lulus` : `Versi ${best.attempt} paling banyak lulus, versi ${last.attempt} yang terbaru`}</span>
        </div>
      )}
      <Person id={COORDINATOR} note={last.selfReview ? "Art Director, model yang sama dengan pembuatnya" : undefined} />
      <h2>{shown.headline}</h2>
      <Markdown>{shown.summary}</Markdown>
      <Checks task={task} open={o.tone !== "pass" && tally(task).total <= 3} />
      <button type="button" className="disclose" onClick={() => panel({ kind: "task", id: task.id })}>Riwayat dan serah terima</button>
    </>
  );
}

function Checks({ task, open }: { task: Task; open: boolean }) {
  const o = outcome(task);
  return (
    <details open={open} className="checks">
      <summary><span className={o.tone}>{o.text}</span> <Tally task={task} /></summary>
      <ul>{task.brief!.criteria.map((c) => <CheckRow key={c.id} task={task} c={c} />)}</ul>
    </details>
  );
}

function CheckRow({ task, c }: { task: Task; c: Criterion }) {
  const k = task.checks[c.id];
  const status = k?.status ?? "untested";
  const say = (to: "pass" | "fail" | "untested") => () => post(`tasks/${task.id}/check`, { criterion: c.id, status: to });
  const mine = k?.by === "lu";
  return (
    <li>
      <Mark status={status} />
      <div>{c.text}<small>{mine ? "Dicek owner. " : ""}{k?.note || `Butuh ${PROOF[c.evidence]}.`}</small></div>
      {["result_ready", "held", "done"].includes(task.state) && (mine
        ? <Action className="link" run={say("untested")}>Batalkan</Action>
        : status === "untested" && <span className="mini"><Action className="link" run={say("pass")} label={`${c.text}: gua cek, lulus`}>Gua cek, lulus</Action><Action className="link" run={say("fail")} label={`${c.text}: gagal`}>Gagal</Action></span>)}
    </li>
  );
}

function Held({ task }: { task: Task }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="box">
      <p>{task.decision!.text}</p>
      <button type="button" onClick={() => setOpen(true)}>Buka brief lanjutan</button>
      {open && <Revise task={task} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function Revise({ task, onClose }: { task: Task; onClose: () => void }) {
  const { s, act } = useApp();
  const result = task.state === "result_ready";
  const [note, setNote] = useState(notes.get(task.id) ?? "");
  const [who, setWho] = useState("auto");
  const [busy, setBusy] = useState(false);
  const roles = [...new Set(task.stages.filter((x) => x.status !== "pending").map((x) => x.role))];
  const keep = (text: string) => {
    setNote(text);
    notes.set(task.id, text);
  };
  return (
    <Dialog title="Minta revisi" onClose={onClose}>
      <h2>{result ? "Apa yang kurang?" : "Apa yang perlu diubah di brief?"}</h2>
      <textarea rows={5} aria-label="Yang perlu diubah" value={note} onChange={(e) => keep(e.target.value)} placeholder={result ? "Contoh: kaki kanan masih geser setelah Hit" : "Contoh: warnanya lebih hangat"} />
      <div className="row end">
        {result && (
          <select aria-label="Yang benerin" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="auto">ChatGPT yang nentuin</option>
            {roles.map((id) => <option key={id} value={id}>{s.roles.find((r) => r.id === id)?.name ?? id}</option>)}
            <option value={COORDINATOR}>Ubah brief-nya</option>
          </select>
        )}
        <button type="button" className="primary" disabled={busy || !note.trim()} onClick={async () => {
          setBusy(true);
          if (await act(() => post(`tasks/${task.id}/revise`, { note, who }))) {
            notes.delete(task.id);
            onClose();
          }
          setBusy(false);
        }}>Kirim revisi</button>
      </div>
    </Dialog>
  );
}

/** Satu keputusan berikutnya, nempel di bawah layar. */
export function Decide({ task, unsure, onAsk }: { task: Task; unsure: Act_[]; onAsk: () => void }) {
  const [revising, setRevising] = useState(false);
  const dialog = revising && <Revise task={task} onClose={() => setRevising(false)} />;
  const ask = <button type="button" className="quiet" onClick={onAsk}>Tanya dulu</button>;
  const revise = <button type="button" onClick={() => setRevising(true)}>Minta revisi</button>;

  if (task.state === "reconcile") {
    return (
      <section className="decide" aria-label="Aksi yang perlu dicek">
        <h2>Aksi ini sempat jalan, tapi hasilnya nggak ketahuan</h2>
        {unsure.map((a) => (
          <div className="row" key={a.id}>
            <p><strong>{a.claim?.summary ?? a.tool}</strong><br />{a.target?.label}. Cek langsung di sana, app nggak bakal ngulang sendiri.</p>
            <Action run={() => post(`actions/${a.id}/reconcile`, { happened: false })}>Nggak jalan</Action>
            <Action run={() => post(`actions/${a.id}/reconcile`, { happened: true })}>Udah jalan</Action>
          </div>
        ))}
      </section>
    );
  }
  if (task.state === "brief_ready") {
    return (
      <section className="decide" aria-label="Keputusan brief">
        <h2>Setujui brief v{task.briefVersion}?</h2>
        <div className="row">
          <p>Ubah Studio, script Blender, kredit, dan upload tetap minta izin satu-satu.</p>
          {ask}{revise}
          <Action className="primary" run={() => post(`tasks/${task.id}/approve`, { version: task.briefVersion })}>Setujui brief</Action>
        </div>
        {dialog}
      </section>
    );
  }
  if (task.state === "result_ready") {
    const left = task.stages.filter((x) => x.status === "pending");
    const n = tally(task);
    // Kalau belum ada yang kebukti, nerima bukan saran utamanya.
    const bare = !n.pass && !task.artifacts.some((a) => !a.stage.includes("/"));
    const [title, cta, effect] = bare
      ? ["Belum ada yang kebukti. Lanjut gimana?", left.length ? "Terima desain" : "Terima apa adanya", "Minta revisi buat nyoba lagi, atau tutup dengan catatan."]
      : left.length
      ? ["Terima desainnya saja?", "Terima desain", `${left.map((x) => x.title).join(", ")} ditahan. Nggak ada upload atau edit Studio.`]
      : n.fail + n.untested
        ? ["Terima dengan catatan?", "Terima dengan catatan", `${[n.fail && `${n.fail} gagal`, n.untested && `${n.untested} belum diuji`].filter(Boolean).join(" dan ")}. Tetap kecatat, dan nggak dianggap lulus.`]
        : ["Terima hasil ini?", "Terima hasil", "Task ditutup. Save dan Publish nggak ikut."];
    return (
      <section className="decide" aria-label="Keputusan hasil">
        <h2>{title}</h2>
        <div className="row">
          <p>{effect}</p>
          {ask}{!bare && revise}
          <Action className={bare ? "" : "primary"} run={() => post(`tasks/${task.id}/accept`, { kind: left.length ? "partial" : "full" })}>{cta}</Action>
          {bare && <button type="button" className="primary" onClick={() => setRevising(true)}>Minta revisi</button>}
        </div>
        {dialog}
      </section>
    );
  }
  const blocked = task.state === "held";
  return (
    <section className="decide" aria-label="Lanjutkan task">
      <h2>{blocked ? "Ada peran yang belum terhubung" : task.state === "failed" ? "Task ini gagal di tengah jalan" : "Task ini berhenti"}</h2>
      <div className="row">
        <p>{blocked ? "Sambungin dulu, atau ambil paket serah terimanya di Detail." : "Lanjutnya dari tahap yang sama. Aksi yang udah jalan nggak diulang."}</p>
        {ask}
        <Action run={() => post(`tasks/${task.id}/cancel`)}>Batalkan task</Action>
        <Action className="primary" run={() => post(`tasks/${task.id}/resume`)}>{blocked ? "Coba lagi" : "Lanjutkan"}</Action>
      </div>
    </section>
  );
}
