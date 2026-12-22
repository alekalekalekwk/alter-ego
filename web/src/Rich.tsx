import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { fixPaths } from "../../refs.ts";
import type { Picture } from "../../shared.ts";
import { Icon } from "./icons.tsx";
import { Copy } from "./ui.tsx";
import { type Shot, Shown } from "./Lightbox.tsx";
import { Action, useApp } from "./ui.tsx";
import { load, post } from "./useStudio.ts";

/** Pesan asal gambar dan link. Tanpa ini nggak ada yang bisa dibuka dari Mac. */
const From = createContext<number | null>(null);

const components: Components = {
  img: ({ src, alt }) => <Inline src={typeof src === "string" ? src : ""} alt={alt ?? ""} />,
  a: ({ href, children }) => <Link to={href ?? ""}>{children}</Link>,
  pre: ({ children }) => <Code>{children}</Code>,
  table: ({ children }) => <div className="grid"><table>{children}</table></div>,
};

/** Alamatnya nggak disaring di sini: gambar cuma lewat server, dan link disaring di komponennya. */
const same = (url: string) => url;

export function Rich({ text, id = null }: { text: string; id?: number | null }) {
  return (
    <From.Provider value={id}>
      <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { aliases: { lua: ["luau"] } }]]} components={components} urlTransform={same}>{fixPaths(text)}</Markdown>
    </From.Provider>
  );
}

function Code({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [lang, setLang] = useState("");
  useEffect(() => setLang(/language-([\w+-]+)/.exec(ref.current?.firstElementChild?.className ?? "")?.[1] ?? ""), [children]);
  return (
    <div className="code">
      <div><span>{lang}</span><Copy text={() => ref.current?.textContent ?? ""}>Salin kode</Copy></div>
      <pre ref={ref}>{children}</pre>
    </div>
  );
}

function Link({ to, children }: { to: string; children: ReactNode }) {
  const id = useContext(From);
  const { act } = useApp();
  if (/^(https?:|mailto:)/i.test(to)) return <a href={to} target="_blank" rel="noreferrer">{children}</a>;
  const local = /^(\/(?!\/)|~\/|\.{1,2}\/|file:)/i.test(to) || (/^[^#:]+\.\w{1,6}$/.test(to) && !to.startsWith("//"));
  if (!local || id === null) return <>{children}</>;
  return <button type="button" className="filelink" title="Tampilkan di Finder" onClick={() => act(() => post("reveal/ref", { eventId: id, src: to }))}>{children}<Icon name="folder" /></button>;
}

function Inline({ src, alt }: { src: string; alt: string }) {
  const id = useContext(From);
  const { s } = useApp();
  const [pic, setPic] = useState<Picture | null>(null);
  const [again, setAgain] = useState(0);
  const [pick, setPick] = useState(0);
  const access = [...s.folders, ...s.hosts].join("\n");
  useEffect(() => {
    if (id === null) return;
    let live = true;
    let wait: ReturnType<typeof setTimeout>;
    const ask = (tries: number) => {
      load<Picture>(`picture/${id}?src=${encodeURIComponent(src)}`).then(
        (p) => {
          if (!live) return;
          setPic(p);
          // Masih diunduh atau nunggu izin macOS. Tanya lagi, makin lama makin jarang.
          if (p.state === "cloud") wait = setTimeout(() => ask(tries + 1), Math.min(1_000 + tries * 500, 10_000));
        },
        (e) => live && setPic({ state: "blocked", why: e instanceof Error ? e.message : "Gambarnya nggak kebaca." }),
      );
    };
    ask(0);
    return () => {
      live = false;
      clearTimeout(wait);
    };
  }, [id, src, again, access]);

  if (pic?.state === "ready") {
    return <Shown shot={{ src: `/media/${pic.media}`, name: pic.name, alt: alt || pic.name, reveal: pic.path && id !== null ? { path: "ref", data: { eventId: id, src } } : undefined }} />;
  }
  const retry = <button type="button" onClick={() => setAgain(again + 1)}>Coba lagi</button>;
  const box = (title: string, detail: ReactNode, buttons?: ReactNode) => (
    <span className="nopic" role="group" aria-label={`Gambar: ${alt || src}`}>
      <Icon name="image" /><span><b>{title}</b><span>{detail}</span>{buttons && <span className="row">{buttons}</span>}</span>
    </span>
  );
  if (!pic) return <span className="nopic loading" role="status" aria-label={`Memuat gambar ${alt}`} />;
  const name = alt || "Gambar";
  if (pic.state === "locked") {
    const folder = pic.folders[Math.min(pick, pic.folders.length - 1)]!;
    return box(name, "Folder gambar ini belum lu izinin buat dibaca Duo Studio.", <>
      {pic.folders.length === 1 ? <code>{folder.label}</code> : (
        <select aria-label="Folder yang diizinin" value={pick} onChange={(e) => setPick(Number(e.target.value))}>
          {pic.folders.map((f, i) => <option key={f.path} value={i}>{f.label}</option>)}
        </select>
      )}
      <Action className="primary" run={() => post("pictures/folder", { eventId: id, src, folder: folder.path })}>Izinkan folder</Action>
    </>);
  }
  if (pic.state === "remote") return box(name, `Gambar ini ada di ${pic.host}. Situsnya bakal tahu waktu gambarnya dimuat.`, <Action className="primary" run={() => post("pictures/host", { eventId: id, src })}>Muat dari {pic.host}</Action>);
  if (pic.state === "cloud") return box(name, "Lagi dibuka. Kalau file-nya di iCloud, tunggu keunduh. Kalau macOS nanya izin folder, klik Izinkan.");
  if (pic.state === "missing") return box(`${name}: file nggak ketemu`, pic.path, retry);
  if (pic.state === "denied") return box(`${name}: ditolak macOS`, `Buka Pengaturan Sistem, Privasi & Keamanan, File dan Folder, lalu nyalain Duo Studio buat ${pic.path}.`, retry);
  return box(`${name}: nggak bisa ditampilkan`, "why" in pic ? pic.why : pic.path, retry);
}

export type { Shot };
