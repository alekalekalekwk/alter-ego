import { useEffect, useState } from "react";
import { type AccessEntry, type AccessLevel, type AccessTerm, LEVEL_LABEL, OP_POLICY, type OpPolicy, type Probe, type TrustRow } from "../../shared.ts";
import { Icon } from "./icons.tsx";
import { Action, Dialog, useApp, when } from "./ui.tsx";
import { load, post } from "./useStudio.ts";

const TERM: Record<AccessTerm, string> = { once: "Sekali saja", task: "Selama task aktif", session: "Selama app kebuka", always: "Selalu, sampai dicabut" };
const tidy = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");
type Tab = "folders" | "run" | "log";

/** Yang ditampilin itu dua hal beda: izin yang dicatat app, dan hasil nyoba buka foldernya. */
function status(r: TrustRow): { text: string; tone: string } {
  if (r.level === "none") return { text: "Dicabut", tone: "off" };
  if (!r.probe) return { text: r.fixed ? "Folder kerja app" : "Belum dites", tone: "wait" };
  return { ok: { text: "Active", tone: "on" }, denied: { text: "Ditolak macOS", tone: "bad" }, missing: { text: "Folder nggak ada", tone: "bad" }, cloud: { text: "Masih di iCloud", tone: "wait" }, error: { text: "Gagal dibaca", tone: "bad" } }[r.probe.state];
}

export function Permissions() {
  const [tab, setTab] = useState<Tab>("folders");
  return (
    <div className="memory access-page">
      <div className="top">
        <div><h1>Izin dan akses</h1><p>Atur sekali, lalu kerjaan rutin jalan tanpa nanya terus. Ubah Studio, upload, kredit, Play, Save, dan script Blender tetap minta izin satu-satu.</p></div>
      </div>
      <div className="tabs pagetabs" role="group" aria-label="Bagian">
        {([["folders", "Folder terpercaya"], ["run", "Eksekusi lokal"], ["log", "Riwayat akses"]] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === "folders" ? <Folders /> : tab === "run" ? <Local /> : <History />}
    </div>
  );
}

type Draft = { path: string; level: AccessLevel; term: AccessTerm; deep: boolean; roles: string[] | null; id?: string; taskId: string | null };

function Folders() {
  const { s, act } = useApp();
  const [edit, setEdit] = useState<Draft | null>(null);
  // Folder kerja app sendiri aman dites langsung. Yang lain nunggu owner, soalnya macOS bisa ikut nanya.
  const own = s.access.rows.find((r) => r.fixed && !r.probe)?.id;
  useEffect(() => void (own && post(`access/${own}/test`).catch(() => {})), [own]);
  const fresh = (path: string, level: AccessLevel = "read"): Draft => ({ path, level, term: "always", deep: true, roles: null, taskId: null });
  const pick = async () => {
    if (!window.duo?.folder) return setEdit(fresh(""));
    const path = await window.duo.folder();
    if (path) setEdit(fresh(path));
  };
  const name = (id: string) => s.roles.find((r) => r.id === id)?.name ?? id;
  return (
    <section className="access-list">
      <div className="row"><h2>Akses proyek</h2><button type="button" className="primary" onClick={() => void pick()}><Icon name="folder" />Tambah folder</button></div>
      <ul>
        {s.access.rows.map((r) => {
          const st = status(r);
          return (
            <li key={r.id}>
              <div className="what"><strong>{r.label}</strong><small title={r.path}>{tidy(r.path)}</small></div>
              <div><span>{LEVEL_LABEL[r.level]}</span><small>{r.roles ? r.roles.map(name).join(", ") : "Semua peran"}{!r.deep && ", tanpa subfolder"}</small></div>
              <div><span className={`tone ${st.tone}`}><i className="dot" />{st.text}</span><small>{r.fixed ? "Selalu" : TERM[r.term]}{r.usedAt && `. Dipakai ${when(r.usedAt)}`}</small></div>
              <div className="row">
                <Action run={() => post<Probe>(`access/${r.id}/test`)}>Tes akses</Action>
                {!r.fixed && <button type="button" onClick={() => setEdit({ path: r.path, level: r.level, term: r.term, deep: r.deep, roles: r.roles, id: r.id, taskId: r.taskId })}>Ubah</button>}
                <Action run={() => post(`access/${r.id}/show`)}>Buka di Finder</Action>
                {!r.fixed && (r.level === "none" ? <Action run={() => post(`access/${r.id}/remove`)}>Hapus dari daftar</Action> : <Action run={() => post(`access/${r.id}/revoke`)}>Cabut</Action>)}
              </div>
              {r.probe && <small className={r.probe.state === "ok" ? "" : "why"}>{r.probe.note} Dites {when(r.probe.at)}.{r.vault && " Vault selalu cuma dibaca."}</small>}
            </li>
          );
        })}
      </ul>
      {s.access.recommended.length > 0 && (
        <>
          <h2>Disaranin, nunggu lu setujui</h2>
          <ul className="wanted">
            {s.access.recommended.map((r) => (
              <li key={r.path}><div className="what"><strong>{r.label}</strong><small title={r.path}>{tidy(r.path)}</small><small>{r.why}</small></div>
                <div className="row"><span>{LEVEL_LABEL[r.level]}</span><button type="button" onClick={() => setEdit(fresh(r.path, r.level))}>Atur</button><Action className="primary" label={`Izinkan ${r.label}`} run={() => post("access/add", fresh(r.path, r.level))}>Izinkan</Action></div></li>
            ))}
          </ul>
        </>
      )}
      <p className="note">File yang kelihatan nyimpen kunci atau password, folder sistem, dan seluruh folder home nggak pernah kebuka lewat sini. Kalau statusnya "Ditolak macOS", izinnya diatur di Pengaturan Sistem, Privasi & Keamanan, File dan Folder.</p>
      {edit && <FolderDialog draft={edit} onClose={() => setEdit(null)} onSave={async (d) => (await act(() => (d.id ? post(`access/${d.id}/change`, { level: d.level, term: d.term, deep: d.deep, roles: d.roles, taskId: d.taskId }) : post("access/add", d)))) && setEdit(null)} />}
    </section>
  );
}

function FolderDialog({ draft, onClose, onSave }: { draft: Draft; onClose: () => void; onSave: (d: Draft) => unknown }) {
  const { s } = useApp();
  const [d, set] = useState(draft);
  const tasks = s.tasks.filter((t) => !["done", "cancelled"].includes(t.state));
  return (
    <Dialog title="Izin folder" onClose={onClose}>
      <h2>{d.id ? "Ubah izin folder" : "Izinkan folder"}</h2>
      <form onSubmit={(e) => { e.preventDefault(); void onSave({ ...d, taskId: d.term === "task" ? (d.taskId ?? tasks[0]?.id ?? null) : null }); }}>
        {draft.path ? <p><code>{tidy(d.path)}</code></p> : <label>Lokasi folder<input required value={d.path} placeholder="/Users/…" onChange={(e) => set({ ...d, path: e.target.value })} /></label>}
        <label>Tingkat izin<select value={d.level} onChange={(e) => set({ ...d, level: e.target.value as AccessLevel })}>{(Object.keys(LEVEL_LABEL) as AccessLevel[]).map((l) => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}</select></label>
        <label>Berlaku<select value={d.term} onChange={(e) => set({ ...d, term: e.target.value as AccessTerm })}>{(Object.keys(TERM) as AccessTerm[]).map((t) => <option key={t} value={t} disabled={t === "task" && !tasks.length}>{TERM[t]}</option>)}</select></label>
        {d.term === "task" && <label>Task<select value={d.taskId ?? tasks[0]?.id} onChange={(e) => set({ ...d, taskId: e.target.value })}>{tasks.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>}
        <fieldset><legend>Peran</legend>
          <label className="check"><input type="checkbox" checked={!d.roles} onChange={(e) => set({ ...d, roles: e.target.checked ? null : s.roles.map((r) => r.id) })} />Semua peran</label>
          {d.roles && s.roles.map((r) => <label key={r.id} className="check"><input type="checkbox" checked={d.roles!.includes(r.id)} onChange={(e) => set({ ...d, roles: e.target.checked ? [...d.roles!, r.id] : d.roles!.filter((x) => x !== r.id) })} />{r.name}</label>)}
        </fieldset>
        <label className="check"><input type="checkbox" checked={d.deep} onChange={(e) => set({ ...d, deep: e.target.checked })} />Termasuk subfolder</label>
        <p className="note">Izin folder nggak nambah kemampuan peran. Peran yang jalan lewat Codex tetap cuma bisa baca.</p>
        <div className="row end"><button type="button" onClick={onClose}>Batal</button><button type="submit" className="primary" disabled={d.roles?.length === 0}>Simpan</button></div>
      </form>
    </Dialog>
  );
}

function Local() {
  const { s } = useApp();
  const { ops, grants, isolation } = s.runner;
  const name = (id: string) => s.roles.find((r) => r.id === id)?.name ?? id;
  return (
    <section className="access-list">
      <div className="row"><h2>Eksekusi lokal</h2><Action run={() => post("access/check")}>Cek ulang kemampuan</Action></div>
      <p className={`tone ${isolation?.ok ? "on" : "bad"}`}><i className="dot" />{isolation ? (isolation.ok ? `Isolasi proses jalan. ${isolation.note}` : `Tes script ditahan. ${isolation.note}`) : "Isolasi belum dicek."}</p>
      <ul className="ops">
        {ops.map((o) => (
          <li key={o.id}>
            <div className="what"><strong>{o.label}</strong><small>{o.about}</small></div>
            <div><span className={`tone ${o.ready ? "on" : "off"}`}><i className="dot" />{o.ready ? "Siap" : "Nggak tersedia"}</span><small>{o.note || (o.runtime ? `${o.runtime.version}, ${o.runtime.path}` : "Kode bawaan app")}</small><small>{o.roles.length ? o.roles.map(name).join(", ") : "Belum ada peran"}</small></div>
            <Policy op={o.id} label={o.label} value={o.policy} code={o.code} />
          </li>
        ))}
      </ul>
      <p className="note">Script jalan tanpa jaringan dan tanpa shell, maksimal 15 menit dan 2 GB memori. Dia cuma bisa baca folder yang dibuka, dan cuma nulis ke folder hasilnya. Nggak ada yang dipasang otomatis.</p>
      <h2>Script yang diizinkan</h2>
      {grants.length ? <ul className="wanted">{grants.map((g) => <li key={g.id}><div className="what"><strong>{g.script}</strong><small>{[name(g.role), g.args.join(" "), g.taskId ? `cuma task ${s.tasks.find((t) => t.id === g.taskId)?.title ?? g.taskId}` : "selama proyek ini"].filter(Boolean).join(", ")}</small><small>Versi {g.bundle.slice(0, 12)}. Kalau isinya berubah, izinnya nggak berlaku lagi.</small></div><Action run={() => post(`runner/${g.id}/revoke`)}>Cabut</Action></li>)}</ul> : <p className="empty">Belum ada. Izinnya diminta waktu script pertama kali mau jalan.</p>}
    </section>
  );
}

function Policy({ op, label, value, code }: { op: string; label: string; value: OpPolicy; code: boolean }) {
  const { act } = useApp();
  // Operasi bawaan nggak ngejalanin script siapa pun, jadi cukup nyala atau mati.
  const all = code ? (Object.keys(OP_POLICY) as OpPolicy[]) : (["off", "project"] as const);
  return <select aria-label={`Kebijakan ${label}`} value={value} onChange={(e) => void act(() => post("runner/policy", { op, policy: e.target.value }))}>{all.map((p) => <option key={p} value={p}>{!code && p === "project" ? "Allow for this project" : OP_POLICY[p]}</option>)}</select>;
}

const BY: Record<AccessEntry["by"], string> = { policy: "kebijakan app", role: "batas peran", secret: "pengaman rahasia", macos: "macOS", provider: "sandbox provider", owner: "owner" };
const SAID: Record<AccessEntry["verdict"], string> = { allow: "Dibolehin", ask: "Ditanyain", deny: "Ditolak", grant: "Diizinkan", revoke: "Dicabut" };
function History() {
  const { s } = useApp();
  const [all, set] = useState<AccessEntry[] | null>(null);
  useEffect(() => void load<AccessEntry[]>("access/log?limit=200").then(set, () => set([])), [s.access, s.runs.length]);
  const name = (id: string) => (id === "lu" ? "Owner" : (s.roles.find((r) => r.id === id)?.name ?? id));
  return (
    <section className="access-list">
      <h2>Riwayat akses</h2>
      <p className="note">Yang dicatat cuma lokasi dan keputusannya. Isi file nggak pernah disimpan di sini.</p>
      {all?.length ? <div className="grid"><table><thead><tr><th>Waktu</th><th>Siapa</th><th>Aksi</th><th>Lokasi</th><th>Hasil</th></tr></thead><tbody>{all.map((e) => <tr key={e.id}><td>{when(e.at)}</td><td>{name(e.role)}</td><td>{e.op}</td><td title={e.path}>{tidy(e.path)}</td><td>{SAID[e.verdict]}<small>{BY[e.by]}{e.note && `, ${e.note}`}</small></td></tr>)}</tbody></table></div> : <p className="empty">Belum ada akses yang dicatat.</p>}
    </section>
  );
}
