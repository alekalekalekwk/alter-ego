import { type FormEvent, type KeyboardEvent, useState } from "react";
import Markdown from "react-markdown";
import { type Asker, type Chat, type Proposal, type TimelineEvent } from "../../shared.ts";
import { type Act, Entry, group, NAMES, TOOLS, useStickyScroll } from "./App.tsx";
import { ImagePicker, useImages } from "./Images.tsx";
import { post } from "./useStudio.ts";

export interface Draft extends Proposal {
  images: string[];
}

export function ChatView({ chat, events, act, error, makeTask }: {
  chat: Chat; events: TimelineEvent[]; act: Act; error: string | null; makeTask: (d: Draft) => void;
}) {
  const [to, setTo] = useState<Asker>("chatgpt");
  const [text, setText] = useState("");
  const pics = useImages();
  const scroll = useStickyScroll([events.length, chat.busy]);
  const ready = !chat.busy && !pics.busy && (text.trim() || pics.images.length);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready) return;
    if (await act(() => post("chat/send", { to, text, images: pics.images }))) {
      setText("");
      pics.clear();
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  /** Gambar yang dikirim user sejak usulan sebelumnya ikut jadi referensi task. */
  const imagesFor = (at: TimelineEvent) => {
    const before = events.filter((e) => e.id < at.id);
    const start = before.findLast((e) => e.kind === "proposal")?.id ?? 0;
    return before.filter((e) => e.id > start && e.lane === "lu" && e.kind === "image").map((e) => e.text).slice(-6);
  };

  return (
    <>
      <header className="top">
        <h2>Obrolan</h2>
        {chat.busy ? (
          <button onClick={() => act(() => post("chat/stop"))}>Hentiin</button>
        ) : (
          events.length > 0 && <button onClick={() => act(() => post("chat/reset"))}>Mulai obrolan baru</button>
        )}
      </header>
      <div className="lanes" {...scroll}>
        <div className="heads" aria-hidden="true"><span className="chatgpt">ChatGPT, art director</span><span className="claude">Claude, programmer</span></div>
        {!events.length && (
          <p className="hint">Tanya atau diskusi sama salah satu. Yang lain otomatis tahu isi obrolannya, jadi lu nggak perlu copy paste.</p>
        )}
        {group(events).map((g) => {
          const e = g[0]!;
          if (e.kind === "proposal") return <ProposalCard key={e.id} event={e} onMake={(p) => makeTask({ ...p, images: imagesFor(e) })} />;
          if (e.kind === "art_direction") return <ArtDirectionCard key={e.id} event={e} act={act} />;
          return <Entry key={e.id} events={g} />;
        })}
        {chat.busy && <p className={`working ${chat.busy}`} role="status">{NAMES[chat.busy]} lagi mikir…</p>}
      </div>
      <form className="talk" onSubmit={send}>
        <fieldset className="to">
          <legend className="sr">Kirim ke</legend>
          {(["chatgpt", "claude"] as const).map((lane) => (
            <label key={lane} className={lane}>
              <input type="radio" name="to" checked={to === lane} onChange={() => setTo(lane)} />
              {NAMES[lane]}
            </label>
          ))}
        </fieldset>
        <label className="sr" htmlFor="talk">Pesan</label>
        <textarea id="talk" rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} onPaste={pics.onPaste}
          placeholder={to === "chatgpt" ? "Tanya soal gaya, ide, atau progres" : "Tanya soal script, bug, atau isi Studio"} />
        {error && <p className="alert" role="alert">{error}</p>}
        <div className="row spread">
          <ImagePicker state={pics} />
          <button className="primary" disabled={!ready}>Kirim ke {NAMES[to]}</button>
        </div>
      </form>
    </>
  );
}

function ProposalCard({ event, onMake }: { event: TimelineEvent; onMake: (p: Proposal) => void }) {
  const p: Proposal = JSON.parse(event.text);
  const tools = TOOLS.filter((t) => p[t.key]).map((t) => t.name);
  return (
    <article className="entry chatgpt review">
      <h3>ChatGPT</h3>
      <h4>Usulan task</h4>
      <Markdown>{p.request}</Markdown>
      {tools.length > 0 && <p>Pakai {tools.join(", ")}.</p>}
      <button className="primary" onClick={() => onMake(p)}>Cek dan jadiin task</button>
    </article>
  );
}

function ArtDirectionCard({ event, act }: { event: TimelineEvent; act: Act }) {
  const [saved, setSaved] = useState(false);
  return (
    <article className="entry chatgpt review">
      <h3>ChatGPT</h3>
      <h4>Usulan arah visual</h4>
      <Markdown>{event.text}</Markdown>
      <button className="primary" disabled={saved} onClick={async () => setSaved(await act(() => post(`chat/art-direction/${event.id}`)))}>
        {saved ? "Tersimpan" : "Simpan jadi arah visual"}
      </button>
    </article>
  );
}
