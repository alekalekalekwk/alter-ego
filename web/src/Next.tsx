import { useEffect, useState } from "react";
import { type Heritage, MAX_AUTO_REVISIONS, nextStep, type State, stateLabel, successor, type Task, type TimelineEvent } from "../../shared.ts";
import { NoteBox } from "./Attach.tsx";
import { clear, peek, ready, useDraft } from "./drafts.ts";
import { Revise } from "./Task.tsx";
import { Action, Dialog, List, useApp } from "./ui.tsx";
import { load, post } from "./useStudio.ts";

const FILE = { same: "Masih sama", changed: "Berubah", missing: "Hilang", unchecked: "Belum bisa dicek" };

/** Isi yang dibawa dari task lama, apa adanya dari hasil cek app. */
export function HeritageView({ h }: { h: Heritage }) {
  const ok = h.passed.filter((p) => p.ok);
  const again = h.passed.filter((p) => !p.ok);
  const count = (s: keyof typeof FILE) => h.files.filter((f) => f.state === s).length;
  const files = (Object.keys(FILE) as (keyof typeof FILE)[]).filter((s) => count(s)).map((s) => `${count(s)} ${FILE[s].toLowerCase()}`).join(", ");
  return (
    <div className="heritage">
      {ok.length > 0 && <><h4>Udah lulus, buktinya masih cocok</h4><List items={ok.map((p) => p.text)} /></>}
      {again.length > 0 && <><h4>Dulu lulus, harus diuji ulang</h4><ul>{again.map((p) => <li key={p.id}>{p.text}<small className="why">{p.why}</small></li>)}</ul></>}
      {h.open.length > 0 && <><h4>Belum lulus</h4><details><summary>{h.open.length} kriteria, {h.open.filter((o) => o.status === "fail").length} gagal</summary><ul>{h.open.map((o) => <li key={o.id}>{o.text}{o.note && <small>{o.note}</small>}</li>)}</ul></details></>}
      {h.left.length > 0 && <><h4>Tahap yang belum kelar</h4><List items={h.left.map((x) => x.title)} /></>}
      {h.problems.length > 0 && <><h4>Kendala yang ikut dibawa</h4><details><summary>{h.problems.length} catatan</summary><List items={h.problems} /></details></>}
      <h4>File dan acuan</h4>
      {h.files.length ? <details><summary>{files}</summary><ul className="files">{h.files.map((f) => <li key={f.path}>{f.name}<small className={f.state === "same" ? "" : "why"}>{FILE[f.state]}{f.note && `. ${f.note}`}</small></li>)}</ul></details> : <p className="empty">Nggak ada file yang kecatat.</p>}
      {h.ran.length > 0 && <><h4>Aksi yang udah kejadian, nggak bakal diulang</h4><List items={h.ran} /></>}
    </div>
  );
}

export function Continue({ task, onClose }: { task: Task; onClose: () => void }) {
  const { s, act, go, notice } = useApp();
  const key = `lanjut:${task.id}`;
  const draft = useDraft(key);
  const [h, set] = useState<Heritage | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const done = task.state === "done";
  const waiting = s.tasks.find((t) => t.id === s.activeTaskId);
  useEffect(() => void load<Heritage>(`tasks/${task.id}/heritage`).then(set, (e: Error) => setError(e.message)), [task.id]);
  return (
    <Dialog title="Lanjutkan sebagai task baru" className="next" drop onClose={onClose}>
      <h2>{done ? "Kembangkan jadi task baru" : "Lanjutkan sebagai task baru"}</h2>
      <p>"{task.title}" tetap {done ? "selesai" : "dibatalkan"}. ChatGPT nulis brief baru dari hasil lamanya, dan nggak ada yang jalan sebelum lu setujui.</p>
      {error ? <p className="problem">{error}</p> : h ? <HeritageView h={h} /> : <p className="empty" role="status">Lagi nyocokin file dan bukti lama…</p>}
      <p className="flags">Izin Studio, upload, kredit, dan persetujuan brief lama nggak ikut kebawa. Semuanya minta izin lagi.</p>
      <NoteBox k={key} rows={3} label="Arahan tambahan" placeholder="Arahan tambahan kalau ada" />
      <div className="row end">
        {waiting && <small>Brief-nya nunggu "{waiting.title}" kelar dulu.</small>}
        <button type="button" onClick={onClose}>Batal</button>
        <button type="button" className="primary" disabled={busy || !h || draft.pics.some((p) => p.state === "loading")} onClick={async () => {
          setBusy(true);
          await act(async () => {
            const d = peek(key);
            const out = await post<{ id: string; made: boolean }>(`tasks/${task.id}/continue`, { note: d.text, images: ready(d) });
            clear(key);
            onClose();
            go(out.id);
            if (!out.made) notice("Task lanjutannya udah ada, jadi yang itu yang dibuka.");
          });
          setBusy(false);
        }}>Bikin task lanjutan</button>
      </div>
    </Dialog>
  );
}

/** Tombol lanjut buat task yang udah ditutup, atau jalan ke lanjutannya kalau udah ada. */
export function ContinueButton({ task, primary = false }: { task: Task; primary?: boolean }) {
  const { s, go } = useApp();
  const [open, setOpen] = useState(false);
  const next = successor(s.tasks, task.id);
  if (next) return <button type="button" onClick={() => go(next.id)}>Buka lanjutannya</button>;
  return <><button type="button" className={primary ? "primary" : ""} onClick={() => setOpen(true)}>{task.state === "done" ? "Kembangkan jadi task baru" : "Lanjutkan sebagai task baru"}</button>{open && <Continue task={task} onClose={() => setOpen(false)} />}</>;
}

const TITLE = { running: "Udah jalan", resume: "Lanjutkan", blocked: "Masih ketahan", continue: "Lanjutkan sebagai task baru?", decide: "Nunggu keputusan lu", held: "Buka tahap yang ditahan?", check: "Cek aksinya dulu" };

/** Jawaban waktu owner minta lanjut. Tombolnya ngikutin kondisi task sekarang, bukan waktu kartunya dibuat. */
export function NextCard({ event: e, threadId }: { event: TimelineEvent; threadId: string }) {
  const { s, go, panel } = useApp();
  const { taskId, text, state, note } = JSON.parse(e.text) as { taskId: string; text: string; state: State; note: string };
  const [checked, setChecked] = useState<string | null>(null);
  const [revising, setRevising] = useState(false);
  const task = s.tasks.find((t) => t.id === taskId);
  if (!task) return <p className="note">"{text}" udah nggak ada.</p>;
  const next = successor(s.tasks, taskId);
  const pick = (what: string) => () => post(`threads/${threadId}/choose`, { eventId: e.id, what });
  const see = <button type="button" onClick={() => go(taskId)}>Buka task</button>;
  if (e.meta?.detail || next || task.state !== state) {
    return (
      <div className="row nextdone"><small>{next ? `"${text}" udah dilanjutin di "${next.title}".` : `"${text}" sekarang: ${stateLabel(task, s)}.`}</small><button type="button" className="link" onClick={() => go(next?.id ?? taskId)}>{next ? "Buka lanjutannya" : "Buka task"}</button></div>
    );
  }
  const step = nextStep(task);
  return (
    <div className="box choice">
      <h3>{TITLE[step.kind]}</h3>
      <p><strong>{task.title}</strong></p>
      <p>{checked ?? (note || step.say)}</p>
      <div className="row">
        {step.kind === "resume" && <><Action className="primary" run={pick("resume")}>Lanjutkan</Action><Action run={pick("talk")}>Nggak jadi</Action></>}
        {step.kind === "blocked" && <><Action className="primary" run={async () => setChecked((await post<{ text: string }>(`tasks/${taskId}/recheck`)).text)}>Cek lagi</Action><Action run={pick("resume")}>Coba jalanin</Action></>}
        {step.kind === "continue" && <><ContinueButton task={task} primary /><Action run={pick("talk")}>Nggak jadi</Action></>}
        {step.kind === "held" && <button type="button" className="primary" onClick={() => setRevising(true)}>Buka brief lanjutan</button>}
        {task.state === "result_ready" && task.round >= MAX_AUTO_REVISIONS && <button type="button" onClick={() => panel({ kind: "task", id: taskId, recover: true })}>Usulan pemulihan</button>}
        {see}
      </div>
      {revising && <Revise task={task} onClose={() => setRevising(false)} />}
    </div>
  );
}

/** Asal dan lanjutan task ini. */
export function Lineage({ task }: { task: Task }) {
  const { s, go } = useApp();
  const next = s.tasks.find((t) => t.parent?.taskId === task.id);
  if (!task.parent && !next) return null;
  return (
    <p className="note">
      {task.parent && <>Lanjutan dari <button type="button" className="link" onClick={() => go(task.parent!.taskId)}>{task.parent.title}</button> </>}
      {next && <>Dilanjutin di <button type="button" className="link" onClick={() => go(next.id)}>{next.title}</button></>}
    </p>
  );
}
