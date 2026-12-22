import { useState } from "react";
import type { Action as Item, ActionKind } from "../../shared.ts";
import { Dialog, List, useApp, useRole } from "./ui.tsx";
import { post } from "./useStudio.ts";

const KIND: Record<ActionKind, { title: string; cta: string; not: string }> = {
  studio: { title: "Izin edit Studio", cta: "Izinkan 1 edit", not: "Nggak mencakup upload, Save, Play, atau Publish." },
  upload: { title: "Izin upload permanen", cta: "Izinkan 1 upload", not: "Nggak mencakup pemasangan, Save, atau Publish." },
  credit: { title: "Izin pakai kredit", cta: "Izinkan 1 generate", not: "Varian atau percobaan berikutnya minta izin lagi." },
  blender: { title: "Izin script Blender", cta: "Izinkan 1 script", not: "Nggak nyentuh Studio atau scene Blender yang lagi lu buka." },
  play: { title: "Izin Play", cta: "Izinkan 1 aksi Play", not: "Play bisa nyentuh data pemain kalau akses DataStore dari Studio nyala." },
  save: { title: "Izin Save", cta: "Izinkan 1 Save", not: "Pemain belum lihat perubahannya. Publish nggak ikut." },
  cloud: { title: "Izin Open Cloud", cta: "Izinkan 1 permintaan", not: "Permintaan ini bisa ngubah data game di Roblox." },
  file: { title: "Izin akses file", cta: "Izinkan sekali", not: "Cuma buat file ini, sekali." },
  folder: { title: "Izin buka folder", cta: "", not: "" },
  run: { title: "Izin jalanin script", cta: "", not: "" },
  other: { title: "Izin aksi Studio", cta: "Izinkan sekali", not: "Cuma buat aksi ini, sekali." },
};

export function Permit(p: { item: Item; onClose: () => void }) {
  return p.item.folder ? <FolderPermit {...p} /> : p.item.run ? <RunPermit {...p} /> : <OnePermit {...p} />;
}

function useDecide(item: Item) {
  const { act } = useApp();
  const [busy, setBusy] = useState(false);
  const decide = async (allow: boolean, more: object = {}) => {
    setBusy(true);
    await act(() => post(`actions/${item.id}/decide`, { hash: item.hash, allow, ...more }));
    setBusy(false);
  };
  return { decide, off: busy || item.status !== "pending" };
}

const DOES = { read: "Baca", create: "Baca dan bikin file baru", write: "Baca, bikin, dan ubah file" };
/** Satu permintaan buat satu folder, walau file yang nunggu banyak. */
function FolderPermit({ item, onClose }: { item: Item; onClose: () => void }) {
  const f = item.folder!;
  const role = useRole(item.role);
  const { s } = useApp();
  const { decide, off } = useDecide(item);
  const [path, setPath] = useState(f.path);
  // Acuan di brief yang udah disetujui dibaca semua peran yang ngerjain dan ngecek, jadi ditawarin sekalian.
  const refs = s.tasks.find((t) => t.id === item.taskId)?.brief?.references ?? [];
  const shared = f.level === "read" && refs.some((r) => r.includes(f.path.replace(/^\/Users\/[^/]+/, "")));
  const [everyone, setEveryone] = useState(shared);
  const allow = (term: "once" | "task" | "always") => decide(true, { folder: { path, term, everyone } });
  return (
    <Dialog title="Izin buka folder" className="permit" onClose={onClose}>
      <p className="kicker">{role.name} mau buka folder</p>
      <h2>Boleh {f.level === "read" ? "baca" : "pakai"} folder "{path.split("/").at(-1)}"?</h2>
      <p>{DOES[f.level]}, termasuk subfolder. Buat task "{s.tasks.find((t) => t.id === item.taskId)?.title}".</p>
      {f.options.length > 1 ? <label className="field">Folder yang dibuka<select value={path} onChange={(e) => setPath(e.target.value)}>{f.options.map((o) => <option key={o.path} value={o.path}>{o.label}</option>)}</select></label> : <p><code>{f.options[0]?.label ?? f.path}</code></p>}
      <details><summary>{f.files.length} file yang diminta</summary><List items={f.files.slice(0, 60)} /></details>
      {item.flags.length > 0 && <div className="flags"><List items={item.flags} /></div>}
      <label className="check"><input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />{shared ? "Buka buat semua peran, soalnya folder ini acuan di brief" : "Peran lain juga boleh, sesuai kemampuannya"}</label>
      <p className="note">Nggak mencakup hapus file, ubah Studio, upload, atau kredit. File yang nyimpen kunci tetap ketutup. Bisa dicabut kapan aja di Izin dan akses.</p>
      {item.blocked && <p className="problem">{item.blocked}</p>}
      <div className="row end">
        <button type="button" disabled={off} onClick={() => void decide(false)}>Tolak</button>
        <button type="button" disabled={off || !!item.blocked} onClick={() => void allow("task")}>Izinkan untuk task ini</button>
        <button type="button" className="primary" disabled={off || !!item.blocked} onClick={() => void allow("always")}>Selalu izinkan untuk proyek ini</button>
      </div>
    </Dialog>
  );
}

const TERMS = { once: "Sekali ini", task: "Izinkan untuk task ini", project: "Izinkan versi ini untuk proyek" };
function RunPermit({ item, onClose }: { item: Item; onClose: () => void }) {
  const r = item.run!;
  const role = useRole(item.role);
  const { decide, off } = useDecide(item);
  return (
    <Dialog title="Izin jalanin script" className="permit" onClose={onClose}>
      <p className="kicker">{role.name} mau jalanin script</p>
      <h2>{item.claim?.summary ?? r.script}</h2>
      {r.changed && <p className="problem">Isi script ini berubah sejak terakhir lu izinin, jadi izinnya diminta lagi.</p>}
      <dl className="facts-list">
        <div><dt>Script</dt><dd><code>{r.script}</code></dd></div>
        {r.args.length > 0 && <div><dt>Argumen</dt><dd><code>{r.args.join(" ")}</code></dd></div>}
        <div><dt>Runtime</dt><dd>{r.runtime}</dd></div>
        <div><dt>Bisa baca</dt><dd>{r.reads.map((x) => <code key={x}>{x}</code>)}</dd></div>
        <div><dt>Nulis ke</dt><dd><code>{r.writes}</code></dd></div>
        <div><dt>Batas</dt><dd>{r.timeout >= 120 ? `${Math.round(r.timeout / 60)} menit` : `${r.timeout} detik`}, tanpa jaringan</dd></div>
      </dl>
      {item.flags.length > 0 && <div className="flags"><h3>Yang perlu diperhatikan</h3><List items={item.flags} /></div>}
      <details><summary>Isi script</summary><pre tabIndex={0}>{item.detail}</pre></details>
      {item.blocked && <p className="problem">{item.blocked}</p>}
      <div className="row end">
        <button type="button" disabled={off} onClick={() => void decide(false)}>Tolak</button>
        {r.terms.map((t, i) => <button key={t} type="button" className={i === r.terms.length - 1 ? "primary" : ""} disabled={off || !!item.blocked} onClick={() => void decide(true, { run: t })}>{TERMS[t]}</button>)}
      </div>
    </Dialog>
  );
}

function OnePermit({ item, onClose }: { item: Item; onClose: () => void }) {
  const { act } = useApp();
  const role = useRole(item.role);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const k = KIND[item.kind];
  const c = item.claim;
  const decide = async (allow: boolean) => {
    setBusy(true);
    await act(() => post(`actions/${item.id}/decide`, { hash: item.hash, allow, note: allow ? undefined : note }));
    setBusy(false);
  };
  const lists: [string, string[]][] = [["Ditambah", c?.adds ?? []], ["Diubah", c?.changes ?? []], ["Dihapus", c?.removes ?? []]];
  return (
    <Dialog title={k.title} className="permit" onClose={onClose}>
      <p className="kicker">{k.title}, {role.name}</p>
      <h2>{c?.summary ?? "Aksi tanpa penjelasan"}</h2>
      {item.target && <p><strong>{item.target.label}</strong><br /><small>Target dibaca app, dan dicek ulang sebelum dijalankan.</small></p>}
      {lists.some(([, l]) => l.length) && <div className="delta">{lists.map(([t, l]) => l.length > 0 && <div key={t}><h3>{t}</h3><List items={l} /></div>)}</div>}
      {c && <p><small>Penjelasan dari {role.name}, belum tentu lengkap. Kode aslinya ada di bawah.</small></p>}
      {item.flags.length > 0 && <div className="flags"><h3>Yang perlu diperhatikan</h3><List items={item.flags} /></div>}
      {item.duplicate && <p className="problem">Aksi yang persis sama udah pernah dijalankan di task ini.</p>}
      <p>{item.cost ? item.cost.label : "0 kredit"}. {k.not}</p>
      <details>
        <summary>Kode lengkap dan cara balikin</summary>
        {c?.rollback && <p>{c.rollback}</p>}
        <pre tabIndex={0}>{item.detail}</pre>
      </details>
      {item.blocked && <p className="problem">Belum bisa diizinkan. {item.blocked}</p>}
      <input value={note} onChange={(e) => setNote(e.target.value)} aria-label="Arahan kalau ditolak" placeholder="Arahan kalau ditolak (opsional)" />
      <div className="row end">
        <button type="button" disabled={busy || item.status !== "pending"} onClick={() => decide(false)}>{note.trim() ? "Tolak dan kirim arahan" : "Tolak"}</button>
        <button type="button" className="primary" disabled={busy || !!item.blocked || item.status !== "pending"} onClick={() => decide(true)}>{busy || item.status === "checking" ? "Ngecek ulang…" : k.cta}</button>
      </div>
    </Dialog>
  );
}
