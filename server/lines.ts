import type { Readable } from "node:stream";

/** Baca stream per baris. Baris yang lewat batas dilaporin, bukan bikin proses mati kehabisan string. */
export function readLines(stream: Readable, max: number, onLine: (line: string) => void, onTooBig: () => void) {
  let parts: Buffer[] = [];
  let size = 0;
  let dead = false;
  stream.on("data", (chunk: Buffer) => {
    if (dead) return;
    let from = 0;
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
      parts.push(chunk.subarray(from, at));
      from = at + 1;
      const line = Buffer.concat(parts).toString("utf8");
      parts = [];
      size = 0;
      if (line) onLine(line);
    }
    if (from === chunk.length) return;
    parts.push(chunk.subarray(from));
    size += chunk.length - from;
    if (size > max) {
      dead = true;
      parts = [];
      onTooBig();
    }
  });
}
