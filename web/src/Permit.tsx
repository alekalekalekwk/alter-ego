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
  other: { title: "Izin aksi Studio", cta: "Izinkan sekali", not: "Cuma buat aksi ini, sekali." },
};

export function Permit({ item, onClose }: { item: Item; onClose: () => void }) {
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
