import { useState } from "react";
import {
  type Action as Act_, bestReview, type Brief, COORDINATOR, type Criterion, type EvidenceKind, MAX_AUTO_REVISIONS, RUNG_LABEL, rungs, type Rung, RUNNING, type Stage, stateLabel, tally, type Task,
} from "../../shared.ts";
import { NoteBox } from "./Attach.tsx";
import { clear, peek, ready, update, useDraft } from "./drafts.ts";
import { Evidence } from "./Media.tsx";
import { ContinueButton, Lineage } from "./Next.tsx";
import { Diff } from "./Panel.tsx";
import { Rich } from "./Rich.tsx";
import { ActivityCard } from "./Team.tsx";
import { Action, Dialog, List, Mark, Person, useApp } from "./ui.tsx";
import { post } from "./useStudio.ts";

const PROOF: Record<EvidenceKind, string> = { file: "isi file", visual: "gambar", motion: "rekaman gerak", audio: "didengar", runtime: "sesi Play", human: "dinilai pemain" };
/** Draf revisi, termasuk komentar dari video dan gambarnya. */
const revision = (id: string) => `revisi:${id}`;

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
  const { s } = useApp();
  return (
    <div className="row tasklinerow">
      <button type="button" className={`taskline ${task.state}`} onClick={onOpen}>
        <strong>{task.title}</strong><span>{stateLabel(task, s)}{task.archivedAt && ", diarsipkan"}{task.brief && <>, <Tally task={task} /></>}</span>
      </button>
      {task.state === "cancelled" && <ContinueButton task={task} />}
    </div>
  );
}

export function TaskBlock({ task }: { task: Task }) {
  const { s, panel } = useApp();
  const stage = current(task);
  const showBrief = task.state === "brief_ready";
  const showResult = !showBrief && task.reviews.some((r) => !r.stage.includes("/")) && (["result_ready", "held", "done", "cancelled"].includes(task.state));
  const waiting = s.queue.includes(task.id) && s.activeTaskId !== task.id;
  return (
    <section className="task" aria-label={task.title}>
      <div className="crumbs">
        <span className={`state ${task.state}`}><i className="dot" />{waiting ? "Antre" : stateLabel(task, s)}</span>
        {task.briefVersion > 0 && <span>Brief v{task.briefVersion}</span>}
        {stage && !showBrief && <span>{stage.title}{stage.attempt > 1 ? `, percobaan ${stage.attempt}` : ""}</span>}
        <button type="button" className="link" onClick={() => panel({ kind: "task", id: task.id })}>Detail</button>
      </div>
      <h1>{task.title}</h1>
      <Lineage task={task} />
      {RUNNING.includes(task.state) && (
        <div className="progress">
          <ActivityCard task={task} />
          {task.stages.length > 1 && <Steps task={task} />}
          <div className="row">
            <Action run={() => post(`tasks/${task.id}/pause`, { on: !task.pauseNext })}>{task.pauseNext ? "Batal jeda" : "Jeda dengan aman"}</Action>
            <Action run={() => post(`tasks/${task.id}/stop`)}>Hentikan sekarang</Action>
          </div>
        </div>
      )}
      {showBrief && <BriefView task={task} />}
      {showResult && <Result task={task} />}
      {task.error && !task.block && <p className="problem">{task.error}</p>}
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
        <ul>{b.criteria.map((c) => <li key={c.id}>{c.text} <span>{task.checks[c.id]?.from ? "udah lulus di task lama, buktinya masih cocok" : <>{PROOF[c.evidence]}{c.required ? "" : ", opsional"}</>}</span></li>)}</ul>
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
      {b.visual_direction && <><h3>Arah visual</h3><Rich text={b.visual_direction} /></>}
      {b.technical_notes && <><h3>Catatan teknis</h3><Rich text={b.technical_notes} /></>}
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
        update(revision(task.id), (d) => ({ ...d, text: [d.text, text].filter(Boolean).join("\n") }));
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
      <Rich text={shown.summary} />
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
      <div>{c.text}<Rungs task={task} id={c.id} /><small>{mine ? "Dicek owner. " : ""}{k?.note || `Butuh ${PROOF[c.evidence]}.`}</small></div>
      {["result_ready", "held", "done"].includes(task.state) && (mine
        ? <Action className="link" run={say("untested")}>Batalkan</Action>
        : status === "untested" && <span className="mini"><Action className="link" run={say("pass")} label={`${c.text}: gua cek, lulus`}>Gua cek, lulus</Action><Action className="link" run={say("fail")} label={`${c.text}: gagal`}>Gagal</Action></span>)}
    </li>
  );
}

/** Lima status bukti yang dihitung sendiri-sendiri, jadi laporan worker nggak keitung sebagai pembuktian. */
export function Rungs({ task, id }: { task: Task; id: string }) {
  const has = rungs(task, id);
  const proof = task.proofs?.[id];
  return (
    <>
      <ul className="rungs">{(Object.keys(RUNG_LABEL) as Rung[]).map((r) => <li key={r} className={has.includes(r) ? "on" : ""}>{RUNG_LABEL[r]}<span className="sr">{has.includes(r) ? ", ya" : ", belum"}</span></li>)}</ul>
      {proof && <small className={proof.state === "failed" ? "why" : ""}>Cek app: {proof.note}</small>}
    </>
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
  const key = revision(task.id);
  const draft = useDraft(key);
  const note = draft.text;
  const [who, setWho] = useState("auto");
  const [busy, setBusy] = useState(false);
  const roles = [...new Set(task.stages.filter((x) => x.status !== "pending").map((x) => x.role))];
  return (
    <Dialog title="Minta revisi" drop onClose={onClose}>
      <h2>{result ? "Apa yang kurang?" : "Apa yang perlu diubah di brief?"}</h2>
      <NoteBox k={key} label="Yang perlu diubah" placeholder={result ? "Contoh: kaki kanan masih geser setelah Hit" : "Contoh: warnanya lebih hangat"} />
      <div className="row end">
        {result && (
          <select aria-label="Yang benerin" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="auto">ChatGPT yang nentuin</option>
            {roles.map((id) => <option key={id} value={id}>{s.roles.find((r) => r.id === id)?.name ?? id}</option>)}
            <option value={COORDINATOR}>Ubah brief-nya</option>
          </select>
        )}
        <button type="button" className="primary" disabled={busy || !note.trim() || draft.pics.some((p) => p.state === "loading")} onClick={async () => {
          setBusy(true);
          if (await act(() => post(`tasks/${task.id}/revise`, { note, who, images: ready(peek(key)) }))) {
            clear(key);
            onClose();
          }
          setBusy(false);
        }}>Kirim revisi</button>
      </div>
    </Dialog>
  );
}

/** Arti nerima hasil ini sekarang: seluruhnya, dengan catatan, atau desainnya aja. */
export function verdict(task: Task): { title: string; cta: string; effect: string; kind: "full" | "partial"; bare: boolean } {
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
  return { title: title!, cta: cta!, effect: effect!, kind: left.length ? "partial" : "full", bare };
}

/** Satu keputusan berikutnya, nempel di bawah layar. */
export function Decide({ task, unsure, onAsk }: { task: Task; unsure: Act_[]; onAsk: () => void }) {
  const { s, panel } = useApp();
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
    const { title, cta, effect, kind, bare } = verdict(task);
    return (
      <section className="decide" aria-label="Keputusan hasil">
        <h2>{title}</h2>
        <div className="row">
          <p>{effect}</p>
          {ask}{task.round >= MAX_AUTO_REVISIONS && kind === "partial" && <button type="button" onClick={() => panel({ kind: "task", id: task.id, recover: true })}>Usulan pemulihan</button>}{!bare && revise}
          <Action className={bare ? "" : "primary"} run={() => post(`tasks/${task.id}/accept`, { kind })}>{cta}</Action>
          {bare && <button type="button" className="primary" onClick={() => setRevising(true)}>Minta revisi</button>}
        </div>
        {dialog}
      </section>
    );
  }
  if (task.state === "cancelled" || task.state === "done") {
    const off = task.state === "cancelled";
    return (
      <section className="decide" aria-label="Task ditutup">
        <h2>{off ? "Task ini udah dibatalkan" : "Task ini udah selesai"}</h2>
        <div className="row"><p>{off ? "Bisa diterusin sebagai task baru yang bawa brief, hasil, dan bukti lamanya." : "Bisa dikembangin jadi task baru yang mulai dari hasil ini."}</p>{ask}<ContinueButton task={task} primary /></div>
      </section>
    );
  }
  const blocked = task.state === "held";
  const b = task.block;
  if (b && blocked) {
    const stage = task.stages.find((x) => x.id === b.stage);
    const name = (id: string) => s.roles.find((r) => r.id === id)?.name ?? id;
    return (
      <section className="decide" aria-label="Task ketahan">
        <h2>Ketahan: {b.what}</h2>
        <div className="row">
          <p>{b.need} Jatah revisi kreatif nggak kepakai, masih {MAX_AUTO_REVISIONS - task.round} dari {MAX_AUTO_REVISIONS}.</p>
          {ask}
          {b.others.map((r) => <Action key={r} run={() => post(`tasks/${task.id}/reassign`, { stage: b.stage, role: r }).then(() => post(`tasks/${task.id}/resume`))}>Pindahin ke {name(r)}</Action>)}
          <Action className="primary" run={() => post(`tasks/${task.id}/resume`)}>Coba lagi{stage ? ` tahap ${stage.title}` : ""}</Action>
        </div>
      </section>
    );
  }
  return (
    <section className="decide" aria-label="Lanjutkan task">
      <h2>{blocked ? "Ada peran yang belum terhubung" : task.state === "failed" ? "Task ini gagal di tengah jalan" : task.paused ? "Task ini dijeda" : "Task ini berhenti"}</h2>
      <div className="row">
        <p>{blocked ? "Sambungin dulu, atau ambil paket serah terimanya di Detail." : "Lanjutnya dari tahap yang sama. Aksi yang udah jalan nggak diulang."}</p>
        {ask}
        <Action run={() => post(`tasks/${task.id}/cancel`)}>Batalkan task</Action>
        <Action className="primary" run={() => post(`tasks/${task.id}/resume`)}>{blocked ? "Coba lagi" : "Lanjutkan"}</Action>
      </div>
    </section>
  );
}
