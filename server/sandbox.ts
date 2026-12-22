import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";

const SEATBELT = "/usr/bin/sandbox-exec";
const MB = 1024 * 1024;
export const MEMORY = 2048 * MB;
const MIN_DISK = 500 * MB;
const KEEP = 64 * 1024;

export interface Fence {
  /** File atau folder yang boleh dibaca. */
  read: string[];
  write: string[];
  /** Menang dari yang lain. */
  denyWrite: string[];
  /** Program yang boleh dijalanin. Selain ini, bikin proses lain ditolak. */
  exec: string[];
}

const q = JSON.stringify;
const paths = (all: string[]) => all.map((p) => `(subpath ${q(p)})`).join(" ");

/** Aturan sandbox macOS: semua ketutup kecuali yang disebut, dan jaringan nggak pernah kebuka. */
export function profile(f: Fence): string {
  return `(version 1)
(deny default)
(import "system.sb")
(deny network*)
(allow process-fork)
(allow process-exec ${paths(f.exec)})
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System") (subpath "/Library/Fonts") ${paths([...f.exec, ...f.read])})
${f.write.length ? `(allow file-read* file-write* ${paths(f.write)})` : ""}
(deny file-read* file-write* (regex #"/\\.env[^/]*$") (regex #"\\.(pem|key|p12|pfx|kdbx)$") (regex #"/(\\.ssh|\\.aws|\\.gnupg|\\.codex|\\.claude)(/|$)") (regex #"/(credentials|secrets)\\.json$"))
${f.denyWrite.length ? `(deny file-write* ${paths(f.denyWrite)})` : ""}
`;
}

export interface Ran {
  exit: number | null;
  /** Dihentiin app karena batas, bukan karena script-nya. */
  killed: "timeout" | "memory" | "disk" | "stopped" | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

/** Jalanin satu program langsung dengan daftar argumen. Nggak ada shell di tengahnya. */
export function run(program: string, args: string[], o: { fence: Fence; cwd: string; env?: Record<string, string>; timeout: number; memory?: number; signal?: AbortSignal; line?: (text: string) => void }): Promise<Ran> {
  return new Promise((done) => {
    const out: Ran = { exit: null, killed: null, stdout: "", stderr: "", error: null };
    if (o.signal?.aborted) return done({ ...out, killed: "stopped" });
    const child = spawn(SEATBELT, ["-p", profile(o.fence), program, ...args], {
      cwd: o.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
      // Env dari app nggak ikut, jadi token atau key yang ada di sana nggak bocor ke script.
      env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: o.cwd, TMPDIR: o.cwd, ...o.env },
    });
    const kill = (why: NonNullable<Ran["killed"]>) => {
      out.killed ??= why;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    };
    const stop = () => kill("stopped");
    o.signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(kill, o.timeout, "timeout");
    const watch = setInterval(() => {
      const ps = spawn("/bin/ps", ["-A", "-o", "pgid=,rss="]);
      let text = "";
      ps.stdout.on("data", (d) => (text += d));
      ps.on("error", () => {});
      ps.on("close", () => {
        const kb = text.split("\n").map((l) => l.trim().split(/\s+/)).filter(([g]) => Number(g) === child.pid).reduce((a, [, r]) => a + Number(r), 0);
        if (kb * 1024 > (o.memory ?? MEMORY)) kill("memory");
      });
      void statfs(o.cwd).then((s) => s.bavail * s.bsize < MIN_DISK && kill("disk"), () => {});
    }, 1_000);
    let rest = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out.stdout = (out.stdout + d).slice(-KEEP);
      const lines = (rest + d).split(/\r?\n|\r/);
      rest = lines.pop()!.slice(-2_000);
      for (const l of lines) o.line?.(l);
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => void (out.stderr = (out.stderr + d).slice(-KEEP)));
    child.on("error", (e) => (out.error = e.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(watch);
      o.signal?.removeEventListener("abort", stop);
      if (rest) o.line?.(rest);
      // Anak proses yang masih ketinggalan ikut dibersihin.
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
      done({ ...out, exit: code });
    });
  });
}

/** Buktiin isolasinya jalan di Mac ini: yang boleh kebaca, yang nggak boleh ketolak, dan jaringan ketutup. */
export async function testIsolation(): Promise<{ ok: boolean; note: string }> {
  if (process.platform !== "darwin") return { ok: false, note: "Isolasi proses baru didukung di macOS." };
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/duo-isolasi-`));
  try {
    writeFileSync(`${dir}/boleh`, "boleh");
    const secret = `${realpathSync(mkdtempSync(`${tmpdir()}/duo-luar-`))}/tutup`;
    writeFileSync(secret, "tutup");
    const fence: Fence = { read: [dir], write: [], denyWrite: [], exec: ["/bin/cat", "/usr/bin/touch", "/usr/bin/nc"] };
    const go = (program: string, ...args: string[]) => run(program, args, { fence, cwd: dir, timeout: 5_000 });
    const [open, shut, write, net] = await Promise.all([go("/bin/cat", `${dir}/boleh`), go("/bin/cat", secret), go("/usr/bin/touch", `${dir}/baru`), go("/usr/bin/nc", "-z", "-G", "2", "1.1.1.1", "53")]);
    rmSync(secret.slice(0, secret.lastIndexOf("/")), { recursive: true });
    if (open.exit !== 0 || open.stdout !== "boleh") return { ok: false, note: `Sandbox macOS nggak jalan di sini. ${open.stderr.trim().slice(0, 200)}` };
    if (shut.exit === 0 || write.exit === 0 || net.exit === 0) return { ok: false, note: "Sandbox macOS nggak nutup file atau jaringan di luar batas." };
    return { ok: true, note: "File di luar folder, tulis file, dan jaringan terbukti ditolak." };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
