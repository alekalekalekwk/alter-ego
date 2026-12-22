import { type ReactNode, useEffect, useState } from "react";
import { CATEGORIES, type ChatPreview, type Conflict, type ContextPack, type MemoryDoc, type MemoryFact, type NoteProposal, type OldChat, type ThreadNote } from "../../shared.ts";
import { Rich } from "./Rich.tsx";
import { DecisionCard } from "./Thread.tsx";
import { Action, Copy, useApp, useRole, when } from "./ui.tsx";
import { load, post } from "./useStudio.ts";

const cat = (id: string) => CATEGORIES.find((c) => c.id === id)!;
const TREE = [cat("overview"), cat("art"), { id: "decisions", name: "Locked Decisions" }, cat("monsters"), cat("map"), cat("fishing"), cat("economy"), cat("gameplay"), cat("audio"), { id: "history", name: "Production History" }, { id: "issues", name: "Pending Issues" }, cat("other")];
const TOOLS = [{ id: "sources", name: "Sumber" }, { id: "conflicts", name: "Pertentangan" }, { id: "proposals", name: "Usulan catatan" }, { id: "import", name: "Impor riwayat" }];
const KIND: Record<MemoryDoc["kind"], string> = { vault: "Vault", report: "Laporan produksi", files: "Daftar file", chat: "Obrolan", task: "Task", import: "Impor" };
const day = (at: number) => new Date(at).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });
const num = (n: number) => n.toLocaleString("id-ID");

/** Ambil data, dan ambil ulang tiap index berubah. */
function useData<T>(path: string | null, stamp: unknown): T | null {
  const [data, set] = useState<{ path: string; value: T } | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true;
    load<T>(path).then((value) => live && set({ path, value }), () => {});
    return () => void (live = false);
  }, [path, stamp]);
  return data && data.path === path ? data.value : null;
}

const STATE = { connected: "terhubung", waiting: "lagi dicek", denied: "belum diizinin", missing: "nggak ketemu" };

/** "Terhubung" cuma dipakai kalau isi Vault beneran kebaca dan ketemu lagi lewat pencarian. */
export function VaultStatus() {
  const { s } = useApp();
  const m = s.memory;
  const vault = m.sources.find((x) => x.kind === "vault");
  if (!vault) return <p className="problem">Belum ada Vault di pengaturan memory.</p>;
  const on = vault.state === "connected" && m.verified !== null;
  const docs = m.sources.reduce((a, x) => a + x.docs, 0);
  const away = m.sources.reduce((a, x) => a + x.cloud + x.errors, 0);
  const open = m.conflicts.filter((c) => c.status === "open").length;
  return (
    <div className="vault">
      <p className={on ? "on" : "off"}><i className="dot" /><b>{on ? "Vault connected" : `Vault ${STATE[vault.state === "connected" ? "waiting" : vault.state]}`}</b></p>
      {!on && vault.note && <p className="problem">{vault.note}</p>}
      {m.error && <p className="problem">{m.error}</p>}
      <dl>
        <div><dt>Last indexed</dt><dd>{m.busy ? "Lagi diindeks…" : m.indexedAt ? when(m.indexedAt) : "Belum pernah"}</dd></div>
        <div><dt>Documents indexed</dt><dd>{num(docs)}</dd></div>
        <div><dt>Unavailable files</dt><dd>{num(away)}</dd></div>
        <div><dt>Pending conflicts</dt><dd>{num(open)}</dd></div>
      </dl>
    </div>
  );
}

export function Memory() {
  const { s } = useApp();
  const [at, setAt] = useState("overview");
  const [doc, setDoc] = useState<number | null>(null);
  const [q, setQ] = useState("");
  const go = (id: string) => (setAt(id), setDoc(null), setQ(""));
  const open = s.memory.conflicts.filter((c) => c.status === "open").length;
  const badge: Record<string, number> = { conflicts: open, proposals: s.memory.proposals };
  const item = (x: { id: string; name: string }) => (
    <li key={x.id}><button type="button" aria-current={(at === x.id && !q) || undefined} onClick={() => go(x.id)}>{x.name}{badge[x.id] ? <em>{badge[x.id]}</em> : null}</button></li>
  );
  const name = [...TREE, ...TOOLS].find((x) => x.id === at)!.name;
  const body = doc !== null ? <Doc id={doc} onBack={() => setDoc(null)} onOpen={setDoc} />
    : q.trim() ? <Found q={q} onOpen={setDoc} />
    : at === "decisions" ? <Decisions onOpen={setDoc} /> : at === "history" ? <Facts name="history" onOpen={setDoc} /> : at === "issues" ? <Facts name="issues" onOpen={setDoc} />
    : at === "sources" ? <Sources /> : at === "conflicts" ? <Conflicts onOpen={setDoc} /> : at === "proposals" ? <Proposals /> : at === "import" ? <Import />
    : <Section name={at} onOpen={setDoc} />;
  return (
    <div className="memory">
      <div className="top">
        <VaultStatus />
        <Action run={() => post("memory/refresh")} disabled={s.memory.busy}>Refresh memory</Action>
      </div>
      <div className="cols">
        <nav aria-label="Project Memory">
          <h2>{s.project}</h2>
          <ul>{TREE.map(item)}</ul>
          <h2>Kelola</h2>
          <ul>{TOOLS.map(item)}</ul>
        </nav>
        <section>
          {doc === null && <input type="search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Cari di memory" placeholder="Cari di semua catatan" />}
          {doc === null && <h1>{q.trim() ? "Hasil pencarian" : name}</h1>}
          {body}
        </section>
      </div>
    </div>
  );
}

function DocRow({ d, more, onOpen }: { d: MemoryDoc; more?: string; onOpen: (id: number) => void }) {
  const name = ["vault", "report"].includes(d.kind) ? d.path : d.title;
  return (
    <li><button type="button" onClick={() => onOpen(d.id)}><strong>{name}</strong>
      <span>{[KIND[d.kind], day(d.date), d.state === "cloud" && "masih di iCloud", d.state === "error" && "gagal dibaca", d.excluded && "dikecualiin", more].filter(Boolean).join(". ")}</span></button></li>
  );
}

function Section({ name, onOpen }: { name: string; onOpen: (id: number) => void }) {
  const { s } = useApp();
  const [all, setAll] = useState(false);
  const data = useData<{ docs: MemoryDoc[]; facts: MemoryFact[] }>(`memory/section?name=${name}`, s.memory.indexedAt);
  if (!data) return <p className="empty">Lagi dibuka…</p>;
  if (!data.docs.length) return <p className="empty">Belum ada catatan di bagian ini.</p>;
  const shown = all ? data.docs : data.docs.slice(0, 40);
  return (
    <>
      {data.facts.length > 0 && <><h3>Kerjaan terakhir</h3><FactList items={data.facts.slice(0, 4)} onOpen={onOpen} /></>}
      <h3>Catatan ({num(data.docs.length)})</h3>
      <ul className="hits">{shown.map((d) => <DocRow key={d.id} d={d} onOpen={onOpen} />)}</ul>
      {shown.length < data.docs.length && <button type="button" onClick={() => setAll(true)}>Tampilkan semua</button>}
    </>
  );
}

function FactList({ items, onOpen, lock }: { items: MemoryFact[]; onOpen: (id: number) => void; lock?: boolean }) {
  return (
    <ul className="facts">
      {items.map((f) => (
        <li key={f.id}>
          <p>{f.text}</p>
          {f.data.state && f.data.state.length > 0 && <p className="states">{f.data.state.map((x) => <span key={x}>{x}</span>)}</p>}
          {f.kind === "milestone" && f.data.summary && <details><summary>Ringkasan dan rollback</summary><p>{f.data.summary}</p>{f.data.rollback && <p>Rollback: {f.data.rollback}</p>}{f.data.paths?.map((p) => <p key={p}><code>{p}</code></p>)}</details>}
          <div className="row"><button type="button" className="link" onClick={() => onOpen(f.doc)}>{f.path}</button><small>{day(f.date)}</small>
            {lock && <Action run={() => post("decisions", { threadId: null, text: f.text, project: !f.data.topics?.length, topic: f.data.topics?.[0]?.slice(0, 40) ?? null, source: `${f.path}, ${day(f.date)}`.slice(0, 200) })}>Kunci</Action>}
          </div>
        </li>
      ))}
    </ul>
  );
}

function Facts({ name, onOpen }: { name: string; onOpen: (id: number) => void }) {
  const { s } = useApp();
  const data = useData<{ facts: MemoryFact[] }>(`memory/section?name=${name}`, s.memory.indexedAt);
  if (!data) return <p className="empty">Lagi dibuka…</p>;
  return (
    <>
      <p className="note">{name === "history" ? "Diambil dari log dan laporan produksi. Label di bawahnya kondisi yang ditulis catatannya, bukan hasil cek app." : "Daftar yang belum dicentang dan bagian pending di catatan."}</p>
      <FactList items={data.facts} onOpen={onOpen} />
      {!data.facts.length && <p className="empty">Belum ada yang ketemu.</p>}
    </>
  );
}

function Decisions({ onOpen }: { onOpen: (id: number) => void }) {
  const { s } = useApp();
  const data = useData<{ facts: MemoryFact[] }>("memory/section?name=decisions", s.memory.indexedAt);
  const mine = s.decisions.filter((d) => d.status !== "released");
  const old = s.decisions.filter((d) => d.status === "released");
  const have = new Set(s.decisions.map((d) => d.text));
  const noted = data?.facts.filter((f) => !have.has(f.text)) ?? [];
  return (
    <>
      <p className="note">Cuma yang lu kunci sendiri yang dianggap keputusan. Usulan AI dan catatan lama nggak pernah terkunci otomatis.</p>
      {mine.map((d) => <DecisionCard key={d.id} d={d} />)}
      {!mine.length && <p className="empty">Belum ada yang dikunci.</p>}
      {old.length > 0 && <details><summary>{old.length} keputusan yang udah dilepas atau diganti</summary>{old.map((d) => <DecisionCard key={d.id} d={d} />)}</details>}
      {noted.length > 0 && <><h3>Kecatat di catatan, belum lu kunci di sini</h3><FactList items={noted} onOpen={onOpen} lock /></>}
    </>
  );
}

function Found({ q, onOpen }: { q: string; onOpen: (id: number) => void }) {
  const [late, setLate] = useState(q);
  useEffect(() => {
    const t = setTimeout(() => setLate(q), 160);
    return () => clearTimeout(t);
  }, [q]);
  const hits = useData<(MemoryDoc & { heading: string; snippet: string })[]>(`memory/search?q=${encodeURIComponent(late)}`, 0);
  if (!hits) return <p className="empty">Lagi dicari…</p>;
  return <ul className="hits">{hits.map((h) => <DocRow key={h.id} d={h} more={h.snippet.replace(/\s+/g, " ")} onOpen={onOpen} />)}{!hits.length && <li className="empty">Nggak ada catatan yang cocok.</li>}</ul>;
}

function Doc({ id, onBack, onOpen }: { id: number; onBack: () => void; onOpen: (id: number) => void }) {
  const { s } = useApp();
  const data = useData<{ doc: MemoryDoc; parts: { heading: string; text: string; date: number }[]; related: { id: number; path: string }[]; canOpen: boolean }>(`memory/doc?id=${id}`, `${s.memory.indexedAt}${s.memory.excluded.length}${s.memory.busy}`);
  const d = data?.doc;
  return (
    <>
      <div className="row"><button type="button" onClick={onBack}>Kembali</button>
        {d && data.canOpen && <Action run={() => post("memory/open", { doc: id })}>Open source</Action>}
        {d && <Action run={() => post("memory/exclude", { doc: id, on: !d.excluded })}>{d.excluded ? "Pakai lagi" : "Exclude source"}</Action>}
        {d?.state === "cloud" && <Action run={() => post("memory/fetch", { doc: id })}>Ambil dari iCloud</Action>}
        {d?.kind === "import" && <Action run={async () => (await post("memory/unimport", { doc: id }), onBack())}>Buang hasil impor</Action>}
      </div>
      {!data || !d ? <p className="empty">Lagi dibuka…</p> : (
        <>
          <h1>{["vault", "report"].includes(d.kind) ? d.path : d.title}</h1>
          <p className="note">{KIND[d.kind]}, diubah {day(d.date)}.{d.excluded && " Dikecualiin, jadi nggak pernah dikirim ke AI."}{d.state === "cloud" && " Isinya masih di iCloud, jadi baru namanya yang kebaca."}</p>
          {data.related.length > 0 && <details><summary>{data.related.length} catatan terkait</summary><div className="row">{data.related.map((r) => <button key={r.id} type="button" onClick={() => onOpen(r.id)}>{r.path.split("/").at(-1)!.replace(".md", "")}</button>)}</div></details>}
          {data.parts.filter((p) => p.text).map((p, i, all) => <div key={i} className="part">{p.heading && p.heading !== all[i - 1]?.heading && <h3>{p.heading}</h3>}<Rich text={p.text} /></div>)}
        </>
      )}
    </>
  );
}

function Sources() {
  const { s } = useApp();
  const m = s.memory;
  return (
    <>
      <p className="note">Semua dibaca di Mac ini dan nggak ada yang ditulis balik. Yang dikirim ke AI cuma potongan yang cocok sama pertanyaan.</p>
      <ul className="facts">
        {m.sources.map((x) => (
          <li key={x.id}><p><b>{x.label}</b>, {STATE[x.state]}</p>
            <small>{num(x.docs)} dokumen{x.packs > 0 && `, ${num(x.packs)} folder aset`}{x.cloud > 0 && `, ${num(x.cloud)} masih di iCloud`}{x.errors > 0 && `, ${num(x.errors)} gagal dibaca`}</small>
            {x.note && <p className="problem">{x.note}</p>}{x.path && <p><code>{x.path.replace(/^\/Users\/[^/]+/, "~")}</code></p>}</li>
        ))}
      </ul>
      {m.verified && <p className="note">Bukti terakhir: isi {m.verified.title} dibaca dan ketemu lagi lewat pencarian, {when(m.verified.at)}.</p>}
      {m.excluded.length > 0 && <><h3>Dikecualiin</h3><ul>{m.excluded.map((k) => <li key={k}>{k.slice(k.indexOf(":") + 1)}</li>)}</ul></>}
    </>
  );
}

function Conflicts({ onOpen }: { onOpen: (id: number) => void }) {
  const { s } = useApp();
  const open = s.memory.conflicts.filter((c) => c.status === "open");
  const done = s.memory.conflicts.filter((c) => c.status === "resolved");
  return (
    <>
      <p className="note">Dicatat waktu ChatGPT nemu dua sumber yang isinya beda. Pilihan lu dikirim ke semua peran, dan catatan aslinya nggak diubah.</p>
      {open.map((c) => <ConflictCard key={c.id} c={c} onOpen={onOpen} />)}
      {!open.length && <p className="empty">Nggak ada yang perlu diputusin.</p>}
      {done.length > 0 && <details><summary>{done.length} udah diputusin</summary><ul>{done.map((c) => <li key={c.id}>{c.about}: {c.choice}</li>)}</ul></details>}
    </>
  );
}

function ConflictCard({ c, onOpen }: { c: Conflict; onOpen: (id: number) => void }) {
  const [other, setOther] = useState("");
  const pick = (choice: string) => () => post("memory/resolve", { id: c.id, choice });
  return (
    <div className="box">
      <h3>{c.about}</h3>
      {[c.a, c.b].map((x, i) => <div key={i} className="row"><p>{x.says}</p><button type="button" className="link" onClick={() => onOpen(x.doc)}>Lihat sumber</button><Action run={pick(x.says)}>Pakai ini</Action></div>)}
      <form className="row" onSubmit={(e) => { e.preventDefault(); void pick(other)(); }}><input value={other} maxLength={600} onChange={(e) => setOther(e.target.value)} aria-label="Jawaban lain" placeholder="Atau tulis yang bener" /><button type="submit" disabled={!other.trim()}>Resolve conflict</button></form>
    </div>
  );
}

function Proposals() {
  const { s } = useApp();
  const list = useData<NoteProposal[]>("memory/proposals", s.memory.proposals);
  return (
    <>
      <p className="note">Dibuat waktu lu nerima hasil task. Vault cuma dibaca: app belum bisa nulis ke sana, jadi salin sendiri kalau cocok.</p>
      {list?.map((p) => (
        <div key={p.id} className="box"><h3>{p.title}: {p.path}</h3><p className="note">{p.isNew ? "Catatan baru." : "Ditambah di akhir catatan."} Dibuat {when(p.at)}.</p>
          <div className="diff">{p.after.map((l, i) => <p key={i}>{l || " "}</p>)}{p.add.map((l, i) => <ins key={i}>{l || " "}</ins>)}</div>
          <div className="row end"><Action run={() => post("memory/dismiss", { id: p.id })}>Abaikan</Action><Copy text={() => p.add.join("\n")}>Salin tambahannya</Copy></div>
        </div>
      ))}
      {list?.length === 0 && <p className="empty">Belum ada usulan.</p>}
    </>
  );
}

type Chat = OldChat & { via: "codex" | "claude"; likely: boolean; imported: boolean };
const RANGE = [[7, "7 hari"], [30, "30 hari"], [0, "Semua"]] as const;

function Import() {
  const { act, notice } = useApp();
  const [days, setDays] = useState<number>(30);
  const [folder, setFolder] = useState("");
  const [only, setOnly] = useState(false);
  const [data, setData] = useState<{ chats: Chat[]; problems: string[] } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [previews, setPreviews] = useState<(ChatPreview & { error?: string })[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setData(null);
    load<{ chats: Chat[]; problems: string[] }>(`memory/history?from=${days ? Date.now() - days * 864e5 : 0}`).then((d) => live && setData(d), (e) => live && setData({ chats: [], problems: [e.message] }));
    return () => void (live = false);
  }, [days]);
  const key = (c: { via: string; id: string }) => `${c.via}:${c.id}`;
  const folders = [...new Set(data?.chats.map((c) => c.folder) ?? [])].sort();
  const shown = data?.chats.filter((c) => (!only || c.likely) && (!folder || c.folder === folder)) ?? [];
  const chosen = data?.chats.filter((c) => picked.includes(key(c))).map(({ via, id }) => ({ via, id })) ?? [];
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await act(fn);
    setBusy(false);
  };
  if (previews) {
    const total = previews.reduce((a, p) => a + (p.relevant ?? 0), 0);
    return (
      <>
        <p className="note">Ini yang bakal masuk. Chat aslinya nggak diubah, dan semuanya ditandai sebagai klaim, bukan keputusan.</p>
        {previews.map((p) => (
          <div key={key(p)} className="box"><h3>{p.title ?? "Chat nggak kebaca"}</h3>
            {p.error ? <p className="problem">{p.error}</p> : <>
              <p>{num(p.relevant)} potongan soal proyek dari {num(p.messages)} pesan. {num(p.same)} udah ada di memory, {num(p.skipped)} dilewat karena nggak nyebut topik proyek.{p.partial && " Chat-nya panjang, jadi cuma 400 giliran terbaru yang dibaca."}</p>
              <p className="note">{num(p.counts.milestone)} milestone, {num(p.counts.decision)} keputusan yang kecatat, {num(p.counts.todo)} pending, {num(p.counts.file)} path file. Topik: {p.topics.join(", ") || "nggak ada"}.</p>
              {p.samples.length > 0 && <details><summary>Contoh isi</summary><ul>{p.samples.map((x, i) => <li key={i}>{x}</li>)}</ul></details>}
            </>}
          </div>
        ))}
        <div className="row end"><button type="button" disabled={busy} onClick={() => setPreviews(null)}>Pilih lagi</button>
          <button type="button" className="primary" disabled={busy || !total} onClick={() => run(async () => {
            const out = await post<{ added: number }[]>("memory/import", { chats: previews.filter((p) => p.relevant).map(({ via, id }) => ({ via, id })) });
            notice(`${num(out.reduce((a, x) => a + x.added, 0))} potongan masuk ke memory.`);
            setPreviews(null);
            setPicked([]);
          })}>Impor {num(total)} potongan</button></div>
      </>
    );
  }
  return (
    <>
      <p className="note">Nggak ada yang diimpor otomatis. Pilih chat, lihat pratinjaunya, baru masukin.</p>
      <div className="row">
        {RANGE.map(([n, label]) => <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}>{label}</button>)}
        <select aria-label="Folder" value={folder} onChange={(e) => setFolder(e.target.value)}><option value="">Semua folder</option>{folders.map((f) => <option key={f} value={f}>{f.split("/").filter(Boolean).slice(-2).join("/") || f}</option>)}</select>
        <label className="check"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />Cuma yang kelihatan soal proyek ini</label>
      </div>
      {!data && <p className="empty">Nyari chat di Mac ini…</p>}
      {data?.problems.map((p) => <p key={p} className="problem">{p}</p>)}
      <ul className="picks">{shown.map((c) => (
        <li key={key(c)}><label className="check"><input type="checkbox" checked={picked.includes(key(c))} onChange={(e) => setPicked(e.target.checked ? [...picked, key(c)].slice(-20) : picked.filter((k) => k !== key(c)))} />
          <span><strong>{c.title}</strong><small>{c.via === "codex" ? "ChatGPT" : "Claude"}, {when(c.at)}, folder {c.folder.split("/").filter(Boolean).at(-1) ?? "nggak ada"}{c.imported && ", udah diimpor"}</small></span></label></li>
      ))}</ul>
      {data && !shown.length && <p className="empty">Nggak ada chat yang cocok sama filter ini.</p>}
      <div className="row end"><button type="button" className="primary" disabled={busy || !chosen.length} onClick={() => run(async () => setPreviews(await post("memory/preview", { chats: chosen })))}>{busy ? "Lagi dibaca…" : `Lihat pratinjau${chosen.length ? ` (${chosen.length})` : ""}`}</button></div>
    </>
  );
}

/** Persis apa yang dikirim ke tiap peran di obrolan ini. */
export function UsedMemory({ threadId, stamp }: { threadId: string; stamp: number }) {
  const { s, open, panel } = useApp();
  const [n, bump] = useState(0);
  const data = useData<{ packs: ContextPack[]; pins: MemoryDoc[]; note: ThreadNote | null }>(`memory/context?thread=${threadId}`, `${stamp}${s.memory.indexedAt}${s.memory.excluded.length}${n}${s.chats.map((c) => c.lane)}`);
  const pin = (doc: number, on: boolean) => async () => (await post("memory/pin", { doc, on, threadId }), bump(n + 1));
  const latest = [...new Map([...(data?.packs ?? [])].reverse().map((p) => [p.role, p])).values()].sort((a, b) => b.at - a.at);
  const pinned = new Set(data?.pins.map((p) => p.id));
  return (
    <section>
      <h3>Memory yang dipakai</h3>
      <VaultStatus />
      <div className="row"><Action run={() => post("memory/refresh")} disabled={s.memory.busy}>Refresh memory</Action><button type="button" onClick={() => { open("memory"); panel(null); }}>Buka Project Memory</button></div>
      {data && data.pins.length > 0 && <><h4>Disematin</h4><ul className="used">{data.pins.map((d) => <li key={d.id}><span>{d.path}</span><Action run={pin(d.id, false)}>Lepas</Action></li>)}</ul></>}
      {latest.map((p) => <Pack key={p.role} p={p}>{(doc) => <Action run={pin(doc, !pinned.has(doc))}>{pinned.has(doc) ? "Unpin" : "Pin context"}</Action>}</Pack>)}
      {data && !latest.length && <p className="empty">Belum ada yang dikirim di obrolan ini.</p>}
      {data?.note && <details><summary>Ringkasan obrolan</summary><p>{data.note.summary}</p>{data.note.open.length > 0 && <ul>{data.note.open.map((q) => <li key={q}>{q}</li>)}</ul>}</details>}
    </section>
  );
}

function Pack({ p, children }: { p: ContextPack; children: (doc: number) => ReactNode }) {
  const role = useRole(p.role);
  const docs = [...new Map(p.items.map((i) => [i.doc, i])).values()];
  return (
    <details>
      <summary>{role.name}: {docs.length} sumber, sekitar {num(Math.round(p.chars / 3.5))} token</summary>
      <p className="note">{when(p.at)}. {p.topics.length ? `Topik: ${p.topics.join(", ")}.` : "Nggak ada topik yang kebaca."}</p>
      <ul className="used">{docs.map((i) => (
        <li key={i.doc}><span>{i.title.split(" › ")[0]}<small>{day(i.date)}, {i.why}</small></span>
          <div className="row">{["vault", "report", "files"].includes(i.kind) && <Action run={() => post("memory/open", { doc: i.doc })}>Open source</Action>}{children(i.doc)}<Action run={() => post("memory/exclude", { doc: i.doc, on: true })}>Exclude source</Action></div></li>
      ))}</ul>
      {p.away.length > 0 && <p className="note">Cocok, tapi masih di iCloud: {p.away.map((a) => a.title).join(", ")}</p>}
      <details><summary>Isi yang dikirim</summary><Rich text={p.text} /></details>
    </details>
  );
}
