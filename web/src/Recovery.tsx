import { useEffect, useState } from "react";
import { type Backup, type CheckRow, MAX_AUTO_REVISIONS, type RunRecord, type Task } from "../../shared.ts";
import type { Recovery as Proposal } from "../../server/recovery.ts";
import { NoteBox } from "./Attach.tsx";
import { clear, peek, ready, useDraft } from "./drafts.ts";
import { Cancel } from "./Inbox.tsx";
import { ContinueButton } from "./Next.tsx";
import { RunCard } from "./Team.tsx";
import { Action, Dialog, List, useApp, when } from "./ui.tsx";
import { load, post } from "./useStudio.ts";

const OPEN = ["result_ready", "held", "stopped", "failed"];
const mb = (n: number) => (n > 1e6 ? `${(n / 1e6).toLocaleString("id-ID", { maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(n / 1e3)).toLocaleString("id-ID")} KB`);

/** Tiga hitungan yang dipisah. Cuma perbaikan kreatif yang makan jatah. */
export function Budget({ task }: { task: Task }) {
  return (
    <dl className="budget">
      <div><dt>Revisi kreatif</dt><dd>{task.round} dari {MAX_AUTO_REVISIONS}</dd></div>
      <div><dt>Kendala teknis</dt><dd>{task.techRound ?? 0}, nggak motong jatah</dd></div>
      <div><dt>Permintaan bukti</dt><dd>{task.evidenceRound}, nggak motong jatah</dd></div>
      {(task.budget ?? []).map((b) => <div key={b.at}><dt>{when(b.at)}</dt><dd>Jatah kepakai {b.from} jadi {b.to}. {b.reason}</dd></div>)}
    </dl>
  );
}

export function Controls({ task }: { task: Task }) {
  const { s } = useApp();
  const [asking, setAsking] = useState(false);
  const done = task.stages.filter((x) => x.report);
  const [stage, setStage] = useState(done.at(-1)?.id ?? "");
  const key = `bukti:${task.id}`;
  const draft = useDraft(key);
  const [dropping, setDropping] = useState(false);
  const live = ["briefing", "working", "reviewing"].includes(task.state);
  const stuck = task.stages.find((x) => x.id === task.block?.stage) ?? task.stages.find((x) => x.status === "blocked" || x.status === "running") ?? task.stages.find((x) => x.status === "pending");
  const others = stuck && OPEN.includes(task.state) ? s.roles.filter((r) => r.via && r.id !== stuck.role && r.id !== "chatgpt" && stuck.tools.every((c) => r.can.includes(c))) : [];
  const again = ["stopped", "failed"].includes(task.state) || (task.state === "held" && task.stages.some((x) => x.status === "blocked"));
  return (
    <section>
      <h3>Kontrol</h3>
      <div className="row">
        {live && <><Action run={() => post(`tasks/${task.id}/pause`, { on: !task.pauseNext })}>{task.pauseNext ? "Batal jeda" : "Jeda"}</Action><Action run={() => post(`tasks/${task.id}/stop`)}>Hentikan</Action></>}
        {again && <Action className="primary" run={() => post(`tasks/${task.id}/resume`)}>{task.state === "stopped" ? "Lanjutkan" : "Ulangi tahap yang gagal"}</Action>}
        {["result_ready", "held"].includes(task.state) && done.length > 0 && <button type="button" onClick={() => setAsking(true)}>Minta bukti</button>}
        {others.map((r) => <Action key={r.id} run={() => post(`tasks/${task.id}/reassign`, { stage: stuck!.id, role: r.id })}>Pindahin {stuck!.title} ke {r.name}</Action>)}
        {["cancelled", "done"].includes(task.state) && <ContinueButton task={task} />}
        {!live && s.activeTaskId !== task.id && task.state !== "reconcile" && (task.archivedAt || !["cancelled", "done"].includes(task.state)) && <Action run={() => post(`tasks/${task.id}/archive`, { on: !task.archivedAt })}>{task.archivedAt ? "Balikin dari arsip" : "Arsipkan"}</Action>}
        {["brief_ready", ...OPEN].includes(task.state) && <button type="button" onClick={() => setDropping(true)}>Batalkan…</button>}
      </div>
      {task.checkpoint && <small>Checkpoint {when(task.checkpoint.at)}, {task.checkpoint.files.length} file dicatat. Kalau ada yang berubah waktu dilanjutin, worker dikasih tahu.</small>}
      {dropping && <Cancel task={task} onClose={() => setDropping(false)} />}
      {asking && (
        <Dialog title="Minta bukti" drop onClose={() => setAsking(false)}>
          <h2>Bukti apa yang kurang?</h2>
          <p>Worker cuma diminta bukti, bukan ngulang kerjaannya. Jatah revisi kreatif nggak kepotong.</p>
          <label className="field">Tahap<select value={stage} onChange={(e) => setStage(e.target.value)}>{done.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
          <NoteBox k={key} rows={4} label="Bukti yang kurang" placeholder="Contoh: gambar kaki kanan di detik 2,4 sampai 3" />
          <div className="row end"><Action className="primary" disabled={!draft.text.trim() || draft.pics.some((p) => p.state === "loading")} run={() => post(`tasks/${task.id}/evidence`, { stage, note: draft.text, images: ready(peek(key)) }).then(() => (clear(key), setAsking(false)))}>Minta bukti</Action></div>
        </Dialog>
      )}
    </section>
  );
}

const ROW = { ok: "✓", missing: "✕", ask: "?", unknown: "?" };
const tail = (label: string) => label.split("/").slice(-2).join("/");
export function PreflightList({ rows }: { rows: Pick<CheckRow, "label" | "state" | "note">[] }) {
  // Acuan yang tinggal nunggu izin folder dijadiin satu baris, soalnya izinnya juga cuma diminta sekali per folder.
  const refs = rows.filter((r) => r.state === "ask" && r.label.startsWith("Baca "));
  const rest = refs.length > 2 ? rows.filter((r) => !refs.includes(r)) : rows;
  return (
    <ul className="preflight">
      {rest.map((r) => <li key={r.label} className={r.state}><i aria-hidden="true">{ROW[r.state]}</i><span>{r.label}{r.note && <small>{r.note}</small>}</span></li>)}
      {refs.length > 2 && <li className="ask"><i aria-hidden="true">?</i><details><summary>{refs.length} file acuan nunggu izin folder. Ditanya sekali per folder.</summary><List items={refs.map((r) => tail(r.label))} /></details></li>}
    </ul>
  );
}

export function Runs({ id }: { id: string }) {
  const { s } = useApp();
  const [all, set] = useState<RunRecord[] | null>(null);
  useEffect(() => void load<RunRecord[]>(`tasks/${id}/runs`).then(set, () => set([])), [id, s.runs.length, s.runs[0]?.status]);
  return all?.length ? <>{all.map((r) => <RunCard key={r.id} run={r} />)}</> : <p className="empty">Belum ada script atau pemeriksaan yang dijalanin app.</p>;
}

interface Row { path: string; label: string; size: number; nowSize: number; hash: string; state: "same" | "changed" | "missing" }
const NOW = { same: "sama", changed: "udah berubah", missing: "udah nggak ada" };

export function Backups({ task }: { task: Task }) {
  const { s, act, notice } = useApp();
  const mine = s.backups.filter((b) => b.taskId === task.id);
  const [seen, setSeen] = useState<{ backup: Backup; files: Row[] } | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const [plan, setPlan] = useState<{ paths: string[]; files: number; size: number; free: number } | null>(null);
  const prepare = async () => {
    const { backup } = await load<Proposal>(`tasks/${task.id}/recovery`);
    if (!backup.paths.length) throw new Error("Belum ada file di task ini yang bisa dibackup.");
    setPlan({ paths: backup.paths, ...(await post<{ files: number; size: number; free: number }>(`tasks/${task.id}/estimate`, { paths: backup.paths })) });
  };
  return (
    <>
      {mine.map((b) => (
        <div key={b.id} className="past">
          <strong>{b.label}</strong>
          <small>{when(b.at)}, {mb(b.size)}, brief v{b.briefVersion}{b.auto && ", otomatis sebelum ditimpa"}</small>
          <small className={b.error ? "why" : ""}>{b.error ?? (b.verifiedAt ? `Checksum cocok, dicek ${when(b.verifiedAt)}` : "Belum dicek")}</small>
          <div className="row"><Action run={() => post(`backups/${b.id}/verify`)}>Cek ulang</Action><Action run={async () => setSeen(await load(`backups/${b.id}/preview`))}>Pulihin…</Action><button type="button" onClick={() => setGone(b.id)}>Hapus…</button></div>
        </div>
      ))}
      {!mine.length && <p className="empty">Belum ada backup dari app buat task ini.</p>}
      <div className="row"><Action run={prepare}>Bikin backup…</Action></div>
      {plan && (
        <Dialog title="Bikin backup" onClose={() => setPlan(null)}>
          <h2>Backup {plan.files} file, {mb(plan.size)}?</h2>
          <p>Sisa disk {mb(plan.free)}. File disalin beneran lalu checksum-nya dicocokin. File aslinya nggak disentuh.</p>
          <details><summary>Daftar file dan folder</summary><List items={plan.paths} /></details>
          <div className="row end"><button type="button" onClick={() => setPlan(null)}>Batal</button><Action className="primary" run={() => post(`tasks/${task.id}/backup`, { paths: plan.paths, label: "Backup dari owner", big: true }).then(() => setPlan(null))}>Bikin backup</Action></div>
        </Dialog>
      )}
      {seen && (
        <Dialog title="Pulihin backup" onClose={() => setSeen(null)}>
          <h2>Pulihin {seen.backup.label}?</h2>
          <p>Salinan ditaruh di folder baru, jadi aman. Kalau ditimpa, versi sekarang disimpan dulu sebagai backup.</p>
          <ul className="files">{seen.files.map((f) => <li key={f.path}>{f.label}<small>{mb(f.size)}, sekarang {NOW[f.state]}{f.state === "changed" && `, ${mb(f.nowSize)}`}</small></li>)}</ul>
          <div className="row end"><button type="button" onClick={() => setSeen(null)}>Batal</button>
            <button type="button" className="danger" disabled={seen.files.every((f) => f.state === "same")} onClick={() => void act(async () => { const r = await post<{ files: number }>(`backups/${seen.backup.id}/restore`, { how: "place" }); setSeen(null); notice(`${r.files} file dibalikin ke tempat asalnya.`); })}>Timpa file sekarang</button>
            <Action className="primary" run={async () => { const r = await post<{ files: number; at: string }>(`backups/${seen.backup.id}/restore`, { how: "copy" }); setSeen(null); notice(`${r.files} file dipulihin ke ${r.at}.`); }}>Pulihin ke folder baru</Action></div>
        </Dialog>
      )}
      {gone && (
        <Dialog title="Hapus backup" onClose={() => setGone(null)}>
          <h2>Hapus backup ini?</h2><p>Salinannya dihapus permanen dan nggak bisa dibalikin. File aslinya nggak ikut kehapus.</p>
          <div className="row end"><button type="button" onClick={() => setGone(null)}>Batal</button><Action className="danger" run={() => post(`backups/${gone}/remove`).then(() => setGone(null))}>Hapus backup</Action></div>
        </Dialog>
      )}
    </>
  );
}

const CAUSE: Record<Proposal["reviews"][number]["cause"], string> = { creative: "Perbaikan kreatif", technical: "Kendala alat", evidence: "Minta bukti", mixed: "Campuran" };

export function Recovery({ task }: { task: Task }) {
  const [p, set] = useState<Proposal | null>(null);
  const [rounds, setRounds] = useState(0);
  const [allow, setAllow] = useState(true);
  const [reason, setReason] = useState("");
  useEffect(() => void load<Proposal>(`tasks/${task.id}/recovery`).then((x) => {
    set(x);
    setRounds(x.budget.restorable);
  }, () => {}), [task.id, task.updatedAt]);
  if (!p) return <p className="empty">Lagi dibaca…</p>;
  const grant = allow && p.noRun.length > 0;
  return (
    <div className="recovery">
      <p>Belum ada yang diubah. Task-nya tetap berhenti sampai lu lanjutin sendiri.</p>
      <h4>Yang udah selesai</h4>{p.done.length ? <List items={p.done.map((x) => x.title)} /> : <p className="empty">Belum ada tahap yang tuntas.</p>}
      <h4>Yang perlu jalan</h4><ul>{p.rerun.map((x) => <li key={x.id}>{x.title}<small>{x.why}</small></li>)}</ul>
      {p.before.length > 0 && <><h4>Yang dulu belum bisa</h4><List items={p.before} /></>}
      {p.now.length > 0 && <><h4>Kondisinya sekarang</h4><PreflightList rows={p.now} /></>}
      <h4>Backup</h4><p>{p.backup.note} {!p.backup.exists && p.backup.paths.length > 0 && `${p.backup.paths.length} lokasi siap dibackup lewat bagian Backup di bawah.`}</p>
      <h4>Sisa kerjaan</h4><p>{p.left.stages} tahap, {p.left.untested} kriteria belum diuji, {p.left.failed} gagal.</p>
      <h4>Kenapa jatah revisinya habis</h4>
      {p.reviews.map((r, i) => <div key={i} className="past"><strong>{CAUSE[r.cause]}{r.counted && ", motong jatah"}</strong><small>Percobaan {r.attempt}. {r.headline}</small>{r.quotes.map((q) => <blockquote key={q}>{q}</blockquote>)}</div>)}
      <p className="note">Penyebabnya ditebak dari kata-kata di review, makanya kutipannya ditampilin. Lu yang mutusin.</p>
      {OPEN.includes(task.state) && (p.budget.used > 0 || p.noRun.length > 0) && (
        <form className="box" onSubmit={(e) => e.preventDefault()}>
          <h4>Yang lu setujui</h4>
          <label className="field">Jatah revisi yang dibalikin<select value={rounds} onChange={(e) => setRounds(Number(e.target.value))}>{Array.from({ length: p.budget.used + 1 }, (_, n) => <option key={n} value={n}>{n} dari {p.budget.used}{n === p.budget.restorable && n > 0 ? " (sesuai usulan)" : ""}</option>)}</select></label>
          {p.noRun.length > 0 && <label className="check"><input type="checkbox" checked={allow} onChange={(e) => setAllow(e.target.checked)} />Buka tes lokal buat {p.noRun.map((x) => x.title).join(", ")}. Tiap script tetap minta izin.</label>}
          <input value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Alasan" placeholder="Alasan, dicatat di riwayat task" />
          <Action className="primary" disabled={reason.trim().length < 3 || (!rounds && !grant)} run={() => post(`tasks/${task.id}/recover`, { rounds, allowRun: grant ? p.noRun.map((x) => x.id) : [], reason })}>Setujui pemulihan</Action>
        </form>
      )}
    </div>
  );
}
