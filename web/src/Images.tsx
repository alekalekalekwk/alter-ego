import { type ClipboardEvent, useState } from "react";
import { upload } from "./useStudio.ts";

const MAX = 6;

/** Gambar yang mau dikirim: pilih file, atau tempel langsung di kotak teks. */
export function useImages(initial: string[] = []) {
  const [images, setImages] = useState<string[]>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async (files: File[]) => {
    const pictures = files.filter((f) => f.type.startsWith("image/"));
    if (!pictures.length) return;
    setError(images.length + pictures.length > MAX ? `Maksimal ${MAX} gambar.` : null);
    setBusy(true);
    try {
      const names = await Promise.all(pictures.slice(0, MAX - images.length).map(upload));
      setImages((old) => [...old, ...names]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  };
  const onPaste = (e: ClipboardEvent) => {
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    void add([...e.clipboardData.files]);
  };
  return { images, busy, error, add, onPaste, remove: (n: string) => setImages((o) => o.filter((i) => i !== n)), clear: () => setImages([]) };
}

export function ImagePicker({ state }: { state: ReturnType<typeof useImages> }) {
  return (
    <div className="pics">
      {state.images.map((name) => (
        <span className="pic" key={name}>
          <img src={`/images/${name}`} alt="Gambar yang dilampirin" />
          <button type="button" onClick={() => state.remove(name)} aria-label="Hapus gambar">×</button>
        </span>
      ))}
      <label className="attach">
        <input type="file" accept="image/*" multiple disabled={state.busy} onChange={(e) => {
          void state.add([...(e.target.files ?? [])]);
          e.target.value = "";
        }} />
        {state.busy ? "Masukin gambar…" : "Tambah gambar"}
      </label>
      {state.error && <p className="alert" role="alert">{state.error}</p>}
    </div>
  );
}
