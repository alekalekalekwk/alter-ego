import { readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * Cuma boleh ada satu server per folder data. Kalau dua, yang kedua bakal ngira task punya
 * yang pertama udah mati.
 */
export function takeLock(path: string): () => void {
  const mine = String(process.pid);
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(path, mine, { flag: "wx" });
      return () => {
        if (read(path) === mine) rmSync(path, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (alive(Number(read(path)))) throw new Error("Duo Studio udah jalan di tempat lain. Tutup dulu yang itu.");
    rmSync(path, { force: true });
  }
  throw new Error("Duo Studio lagi dibuka di tempat lain. Coba lagi.");
}

function read(path: string) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function alive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
