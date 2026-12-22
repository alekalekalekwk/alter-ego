import { type KeyboardEvent, lazy, Suspense, useEffect, useRef, useState } from "react";
import type { Artifact, Task } from "../../shared.ts";
import { Icon } from "./icons.tsx";
import { Dialog, Mark } from "./ui.tsx";

const Model = lazy(() => import("./Model.tsx"));
const url = (a: Artifact) => `/media/${a.media}`;
const short = (a: Artifact) => a.name.split("/").at(-1)!;
/** Tangkapan layar cuma punya nama acak, jadi dikasih nomor. */
const label = (a: Artifact, i: number) => (/^[0-9a-f]{8}-[0-9a-f-]{27}\./.test(short(a)) ? `Gambar ${i + 1}` : short(a).replace(/\.\w+$/, ""));
const clock = (t: number) => `${t.toFixed(2).replace(".", ",")} dtk`;

interface Tab {
  key: string;
  label: string;
  items: Artifact[];
}

/** Bukti dari satu percobaan, plus percobaan sebelumnya buat dibandingin. */
function tabsFor(task: Task, stage: string, attempt: number): Tab[] {
  const now = task.artifacts.filter((a) => a.stage === stage && a.attempt === attempt && a.kind !== "file");
  const before = task.artifacts.filter((a) => a.stage === stage && a.attempt === attempt - 1);
  const tabs: Tab[] = now.filter((a) => a.kind === "model").map((a) => ({ key: a.id, label: "Model 3D", items: [a] }));
  const pictures = now.filter((a) => a.kind === "image");
  const old = before.filter((a) => a.kind === "image");
  if (pictures.length === 2 || (pictures.length && old.length)) {
    const pair = pictures.length === 2 ? pictures : [old.at(-1)!, pictures.at(-1)!];
    tabs.push({ key: "banding", label: "Bandingkan", items: pair });
  }
  if (pictures.length !== 2) for (const [i, a] of pictures.entries()) tabs.push({ key: a.id, label: pictures.length === 1 ? "Gambar" : `Gambar ${i + 1}`, items: [a] });
  for (const a of now.filter((x) => x.kind === "video")) {
    const twin = before.find((b) => b.kind === "video" && short(b) === short(a));
    tabs.push({ key: a.id, label: short(a).replace(/\.\w+$/, ""), items: twin ? [twin, a] : [a] });
  }
  for (const a of now.filter((x) => x.kind === "audio")) tabs.push({ key: a.id, label: short(a), items: [a] });
  return tabs;
}

export function Evidence({ task, stage, attempt, onComment }: { task: Task; stage: string; attempt: number; onComment: (text: string) => void }) {
  const tabs = tabsFor(task, stage, attempt);
  const [key, setKey] = useState<string | null>(null);
  const [big, setBig] = useState<Artifact | null>(null);
  const tab = tabs.find((t) => t.key === key) ?? tabs[0];
  if (!tab) return <p className="empty">Belum ada media dari versi ini. Cek kriteria dan laporannya di bawah.</p>;
  const [a] = tab.items as [Artifact];
  return (
    <div className="evidence">
      <div className="tabs">
        {tabs.map((t) => <button key={t.key} type="button" aria-pressed={t === tab} onClick={() => setKey(t.key)}>{t.label}</button>)}
        <span>{tab.items.at(-1)!.source}</span>
      </div>
      {a.kind === "model" && <Suspense fallback={<p className="empty">Memuat viewer…</p>}><Model key={a.media} src={url(a)} name={short(a)} /></Suspense>}
      {a.kind === "image" && (
        <div className="pictures">
          {tab.items.map((i, n) => (
            <button key={i.id} type="button" aria-label={`Perbesar ${label(i, n)}`} onClick={() => setBig(i)}>
              <img src={url(i)} alt={label(i, n)} />
              {tab.items.length > 1 && <span>{i.attempt !== attempt ? `Versi ${i.attempt}` : tab.items.every((x) => x.attempt === attempt) ? label(i, n) : `Versi ${attempt}`}</span>}
            </button>
          ))}
        </div>
      )}
      {a.kind === "video" && <Video key={tab.key} items={tab.items} onComment={onComment} />}
      {a.kind === "audio" && <Audio item={a} />}
      {big && <Dialog title={short(big)} className="wide" onClose={() => setBig(null)}><img src={url(big)} alt={short(big)} /><p>{big.name}, sha256 {big.hash.slice(0, 12)}</p></Dialog>}
    </div>
  );
}

/** Dua versi diputar barengan, diselarasin di penanda yang namanya sama. */
function Video({ items, onComment }: { items: Artifact[]; onComment: (text: string) => void }) {
  const refs = useRef<(HTMLVideoElement | null)[]>([]);
  const main = items.at(-1)!;
  const clip = main.clip;
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [loop, setLoop] = useState<[number | null, number | null]>([null, null]);
  const [note, setNote] = useState("");
  const lead = () => refs.current[items.length - 1]!;
  const fps = clip?.fps;

  const offset = (() => {
    const other = items.length > 1 ? items[0]!.clip : undefined;
    const same = clip?.markers.find((m) => other?.markers.some((o) => o.name === m.name));
    return same ? other!.markers.find((o) => o.name === same.name)!.time - same.time : 0;
  })();
  const seek = (t: number) => {
    const at = Math.min(Math.max(0, t), length || t);
    lead().currentTime = at;
    if (items.length > 1) refs.current[0]!.currentTime = Math.max(0, at + offset);
    setTime(at);
  };
  const toggle = () => {
    const on = !playing;
    for (const v of refs.current.slice(0, items.length)) if (v) on ? void v.play() : v.pause();
    setPlaying(on);
  };
  const jump = (t: number) => {
    if (playing) toggle();
    seek(t);
  };
  useEffect(() => {
    for (const v of refs.current) if (v) v.playbackRate = rate;
  }, [rate]);
  useEffect(() => {
    if (!playing) return;
    let id = 0;
    const tick = () => {
      const t = lead().currentTime;
      if (loop[0] !== null && loop[1] !== null && t >= loop[1]) seek(loop[0]);
      else setTime(t);
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  });
  const onKey = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === "INPUT" && (e.target as HTMLInputElement).type !== "range") return;
    // Tanpa fps sumber yang jelas, geser pakai waktu dan nggak ngaku per frame.
    const step = fps ? 1 / fps : 0.05;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      jump(time + (e.key === "ArrowRight" ? step : -step));
    }
  };

  return (
    <div className="video" onKeyDown={onKey}>
      <div className="pictures">
        {items.map((a, i) => (
          <div key={a.id}>
            <video ref={(el) => void (refs.current[i] = el)} src={url(a)} muted={i < items.length - 1} playsInline preload="auto"
              onLoadedMetadata={(e) => i === items.length - 1 && setLength(e.currentTarget.duration)} onEnded={() => i === items.length - 1 && setPlaying(false)} />
            {items.length > 1 && <span>Versi {a.attempt}</span>}
          </div>
        ))}
      </div>
      <div className="transport">
        <button type="button" className="iconbtn" aria-label={playing ? "Jeda" : "Putar"} onClick={toggle}><Icon name={playing ? "pause" : "play"} /></button>
        <div className="scrub">
          <input type="range" min={0} max={length || 1} step={fps ? 1 / fps : 0.01} value={time} aria-label="Posisi video" aria-valuetext={clock(time)} onChange={(e) => jump(Number(e.target.value))} />
          {clip?.markers.map((m) => <button key={m.name} type="button" className="flag" style={{ left: `${(m.time / (length || 1)) * 100}%` }} onClick={() => jump(m.time)}>{m.name}</button>)}
        </div>
        <output>{clock(time)}{fps ? `, frame ${Math.round(time * fps)}` : ""}</output>
      </div>
      <div className="transport">
        {[1, 0.5, 0.25].map((r) => <button key={r} type="button" aria-pressed={rate === r} onClick={() => setRate(r)}>{String(r).replace(".", ",")}×</button>)}
        <button type="button" aria-pressed={loop[0] !== null} onClick={() => setLoop([time, loop[1] !== null && loop[1] > time ? loop[1] : null])}>In</button>
        <button type="button" aria-pressed={loop[1] !== null} disabled={loop[0] === null || time <= loop[0]} onClick={() => setLoop([loop[0], time])}>Out</button>
        {loop[0] !== null && <button type="button" onClick={() => setLoop([null, null])}>Hapus loop</button>}
        <span>{fps ? `Panah kiri dan kanan: satu frame, sumber ${fps} fps` : "Fps sumber nggak dicantumin, jadi geser pakai waktu"}</span>
      </div>
      {!!clip?.cases.length && (
        <table>
          <caption>Kasus uji. Klik buat lompat ke cuplikannya.</caption>
          <tbody>
            {clip.cases.map((c, i) => (
              <tr key={i}><td><button type="button" onClick={() => jump(c.time)}>{c.name}</button></td><td><Mark status={c.status} /></td><td>{c.note}</td><td>{clock(c.time)}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      <form className="comment" onSubmit={(e) => {
        e.preventDefault();
        if (!note.trim()) return;
        onComment(`[${short(main)}, ${clock(time)}${fps ? `, frame ${Math.round(time * fps)}` : ""}, versi ${main.attempt}, sha256 ${main.hash.slice(0, 12)}] ${note.trim()}`);
        setNote("");
      }}>
        <input value={note} onChange={(e) => setNote(e.target.value)} aria-label="Komentar di waktu ini" placeholder={`Komentar di ${clock(time)}`} />
        <button type="submit" disabled={!note.trim()}>Tambah ke revisi</button>
      </form>
    </div>
  );
}

/** Bentuk gelombang dari file lokal. Muter ulang nggak pernah generate apa pun. */
function Audio({ item }: { item: Artifact }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [loop, setLoop] = useState(false);
  const [info, setInfo] = useState("");
  useEffect(() => {
    let live = true;
    void (async () => {
      const ctx = new OfflineAudioContext(1, 1, 44_100);
      const data = await ctx.decodeAudioData(await (await fetch(url(item))).arrayBuffer());
      const c = canvas.current;
      if (!live || !c) return;
      const wave = data.getChannelData(0);
      const g = c.getContext("2d")!;
      g.fillStyle = getComputedStyle(c).color;
      const step = Math.max(1, Math.floor(wave.length / c.width));
      let sum = 0;
      for (let x = 0; x < c.width; x++) {
        let peak = 0;
        for (let i = x * step; i < Math.min(wave.length, (x + 1) * step); i++) {
          peak = Math.max(peak, Math.abs(wave[i]!));
          sum += wave[i]! ** 2;
        }
        g.fillRect(x, (c.height * (1 - peak)) / 2, 1, Math.max(1, c.height * peak));
      }
      const db = 10 * Math.log10(sum / wave.length || 1e-9);
      setInfo(`${data.duration.toFixed(1).replace(".", ",")} detik, rata-rata ${db.toFixed(0)} dBFS`);
    })().catch(() => live && setInfo("Bentuk gelombangnya nggak kebaca, tapi file-nya tetap bisa diputar."));
    return () => void (live = false);
  }, [item]);
  return (
    <div className="audio">
      <canvas ref={canvas} width={800} height={90} aria-hidden="true" />
      <audio controls loop={loop} src={url(item)} />
      <div className="transport"><button type="button" aria-pressed={loop} onClick={() => setLoop(!loop)}>Loop</button><span>{info}</span></div>
    </div>
  );
}
