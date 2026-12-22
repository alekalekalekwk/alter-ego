import { type CSSProperties, type ReactNode, createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CheckStatus, Role, Snapshot } from "../../shared.ts";
import { Icon } from "./icons.tsx";
import type { Shot } from "./Lightbox.tsx";

export type Act = (fn: () => Promise<unknown>) => Promise<boolean>;

/** Yang dibutuhin hampir semua komponen. */
export interface Item {
  label: string;
  run: () => Promise<unknown>;
  danger?: boolean;
}

declare global {
  interface Window {
    /** Cuma ada di app Mac. */
    duo?: { menu: (labels: string[]) => Promise<number>; folder?: (from?: string) => Promise<string | null> };
  }
}

interface Shared {
  s: Snapshot;
  act: Act;
  open: (threadId: string | null) => void;
  /** Buka obrolan asal task ini, langsung ke task-nya. */
  go: (taskId: string) => void;
  panel: (p: PanelId) => void;
  /** Buka lembar izin. Tempat munculnya bisa di mana aja, izinnya tetap satu. */
  permit: (actionId: string) => void;
  view: (items: Shot[], at: number) => void;
  /** Menu di titik ini. "native" pakai menu bawaan macOS kalau lagi di app. */
  menu: (items: Item[], x: number, y: number, native?: boolean) => void;
  /** Kabar singkat yang bisa diurungkan. */
  notice: (text: string, undo?: () => Promise<unknown>) => void;
}
export const Studio = createContext<Shared>(null!);
export const useApp = () => useContext(Studio);
export type PanelId = { kind: "context" } | { kind: "task"; id: string; recover?: boolean } | { kind: "files" | "jobs"; role: string } | { kind: "run"; id: string } | { kind: "coord"; id: string } | null;

export function useRole(id: string): Pick<Role, "id" | "name" | "title" | "color"> & Partial<Role> {
  const { s } = useApp();
  return s.roles.find((r) => r.id === id) ?? { id, name: id, title: "Peran yang udah dihapus", color: { dark: "#AFB8BA", light: "#50605B" } };
}

export const tint = (c: Role["color"]) => ({ "--role": `light-dark(${c.light}, ${c.dark})` }) as CSSProperties;

export function Person({ id, note }: { id: string; note?: string }) {
  const r = useRole(id);
  return (
    <div className="person" style={tint(r.color)}>
      <i className="dot" /><strong>{r.name}</strong><span>{note ?? r.title}</span>
    </div>
  );
}

export const CHECK: Record<CheckStatus, string> = { pass: "Lulus", fail: "Gagal", untested: "Belum diuji", na: "Tidak berlaku" };

export const Mark = ({ status }: { status: CheckStatus }) => (
  <span className={`mark ${status}`}><Icon name={status} />{CHECK[status]}</span>
);

/** Fokus awal di tombol tutup, jadi Enter nggak pernah nyetujuin apa pun. */
export function Dialog({ title, onClose, children, className = "", drop }: { title: string; onClose: () => void; children: ReactNode; className?: string; drop?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} data-drop={drop || undefined} className={`sheet ${className}`} aria-label={title} onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()}>
      <div className="inner">
        <button className="x" aria-label="Tutup" autoFocus onClick={() => ref.current?.close()}><Icon name="close" /></button>
        {children}
      </div>
    </dialog>
  );
}

/** Tombol yang ngunci diri selama aksinya jalan, jadi klik ganda nggak ngirim dua kali. */
export function Action({ run, children, className = "", disabled, label }: { run: () => Promise<unknown>; children: ReactNode; className?: string; disabled?: boolean; label?: string }) {
  const { act } = useApp();
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  return (
    <button type="button" className={className} disabled={disabled || busy} aria-label={label} onClick={async () => {
      setBusy(true);
      await act(run);
      if (live.current) setBusy(false);
    }}>{children}</button>
  );
}

export function Menu({ items, x, y, onClose }: { items: Item[]; x: number; y: number; onClose: () => void }) {
  const { act } = useApp();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const from = document.activeElement as HTMLElement | null;
    el.showPopover();
    el.style.left = `${Math.max(8, Math.min(x, innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(y, innerHeight - el.offsetHeight - 8))}px`;
    el.querySelector("button")!.focus();
    return () => {
      if (!document.activeElement || document.activeElement === document.body) from?.focus();
    };
  }, []);
  return (
    <div ref={ref} popover="auto" className="menu" role="menu" onToggle={(e) => e.newState === "closed" && onClose()} onKeyDown={(e) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const all = [...ref.current!.querySelectorAll("button")];
      all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]!.focus();
    }}>
      {items.map((i) => <button key={i.label} type="button" role="menuitem" className={i.danger ? "red" : ""} onClick={() => { onClose(); void act(i.run); }}>{i.label}</button>)}
    </div>
  );
}

/** Salin teks, dan bilang udah kesalin sebentar. */
export function Copy({ text, children, icon }: { text: () => string; children: string; icon?: boolean }) {
  const { act } = useApp();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1_600);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button type="button" aria-label={icon ? (done ? "Disalin" : children) : undefined} title={icon ? children : undefined} onClick={async () => setDone(await act(() => navigator.clipboard.writeText(text())))}>
      {icon ? <Icon name={done ? "pass" : "copy"} /> : done ? "Disalin" : children}
    </button>
  );
}

/** Kabar yang selalu kelihatan. Dialog yang kebuka ngunci isi di luarnya, jadi kabarnya nempel di dalam dialog itu supaya tombolnya bisa diklik. */
export function Toast({ children, className = "", role }: { children: ReactNode; className?: string; role: "alert" | "status" }) {
  const [host, setHost] = useState<Element | null>(null);
  useEffect(() => {
    const top = [...document.querySelectorAll("dialog[open]")].at(-1);
    setHost(top ?? document.body);
    const back = () => setHost(document.body);
    top?.addEventListener("close", back);
    return () => top?.removeEventListener("close", back);
  }, []);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.showPopover(), [host]);
  return host && createPortal(<div ref={ref} popover="manual" className={`toast ${className}`} role={role}>{children}</div>, host);
}

const TIME = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
export const when = (at: number) => TIME.format(at);
export const List = ({ items }: { items: string[] }) => <ul>{items.map((i, n) => <li key={n}>{i}</li>)}</ul>;

export function useWidth() {
  const [w, set] = useState(innerWidth);
  useEffect(() => {
    const fn = () => set(innerWidth);
    addEventListener("resize", fn);
    return () => removeEventListener("resize", fn);
  }, []);
  return w;
}
