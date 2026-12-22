import { type CSSProperties, type ReactNode, createContext, useContext, useEffect, useRef, useState } from "react";
import type { CheckStatus, Role, Snapshot } from "../../shared.ts";
import { Icon } from "./icons.tsx";

export type Act = (fn: () => Promise<unknown>) => Promise<boolean>;

/** Yang dibutuhin hampir semua komponen. */
export const Studio = createContext<{ s: Snapshot; act: Act; open: (threadId: string | null) => void; panel: (p: PanelId) => void }>(null!);
export const useApp = () => useContext(Studio);
export type PanelId = { kind: "context" } | { kind: "task"; id: string } | null;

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
export function Dialog({ title, onClose, children, className = "" }: { title: string; onClose: () => void; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className={`sheet ${className}`} aria-label={title} onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()}>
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
