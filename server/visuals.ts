import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { BadAction } from "./errors.ts";
import { parseCsv } from "./verify.ts";

const exec = promisify(execFile);
const SIPS = "/usr/bin/sips";
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const FONT = 'font-family="Helvetica, Arial, sans-serif"';
const COLORS = ["#206749", "#61409A", "#205B78", "#874443", "#7A4A1C", "#50605B"];

export async function toPng(from: string, to: string) {
  await exec(SIPS, ["-s", "format", "png", from, "--out", to]);
  if (!existsSync(to)) throw new BadAction("Gambarnya nggak bisa dibikin.");
}

/** Grafik garis dari kolom CSV. Angkanya dibaca apa adanya, dan baris yang bukan angka bikin gagal. */
export function chartSvg(raw: string, c: { x: string; y: string[] }, title: string): string {
  const [head, ...rows] = parseCsv(raw);
  const col = (name: string) => {
    const i = head?.map((h) => h.trim()).indexOf(name) ?? -1;
    if (i < 0) throw new BadAction(`Kolom ${name} nggak ada.`);
    return rows.map((r) => Number((r[i] ?? "").trim() || Number.NaN));
  };
  const xs = col(c.x);
  const ys = c.y.slice(0, 6).map((name) => ({ name, v: col(name) }));
  if (!ys.length || !rows.length) throw new BadAction("Datanya kosong.");
  const bad = [xs, ...ys.map((y) => y.v)].flat().filter((n) => !Number.isFinite(n)).length;
  if (bad) throw new BadAction(`${bad} nilai bukan angka, jadi grafiknya nggak dibikin.`);
  const min = (a: number[]) => a.reduce((m, n) => Math.min(m, n), Infinity);
  const max = (a: number[]) => a.reduce((m, n) => Math.max(m, n), -Infinity);
  const all = ys.flatMap((y) => y.v);
  const [x0, x1, y0, y1] = [min(xs), max(xs), min(all), max(all)];
  const [W, H, L, R, T, B] = [1200, 640, 90, 30, 90, 60];
  const px = (x: number) => L + ((x - x0) / (x1 - x0 || 1)) * (W - L - R);
  const py = (y: number) => H - B - ((y - y0) / (y1 - y0 || 1)) * (H - T - B);
  const num = (n: number) => String(Number(n.toPrecision(4)));
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const line = (v: number[]) => xs.map((x, i) => [x, v[i]!] as const).sort((a, b) => a[0] - b[0]).map(([x, y]) => `${px(x).toFixed(1)},${py(y).toFixed(1)}`).join(" ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#fff"/>
<text x="${L}" y="36" ${FONT} font-size="22" fill="#17201D">${esc(title || `${c.y.join(", ")} terhadap ${c.x}`)}</text>
${ys.map((y, i) => `<rect x="${L + i * 180}" y="54" width="12" height="12" fill="${COLORS[i]}"/><text x="${L + 18 + i * 180}" y="65" ${FONT} font-size="14" fill="#17201D">${esc(y.name.slice(0, 20))}</text>`).join("")}
${ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${py(y0 + (y1 - y0) * t)}" y2="${py(y0 + (y1 - y0) * t)}" stroke="#DCE2DF"/><text x="${L - 10}" y="${py(y0 + (y1 - y0) * t) + 5}" text-anchor="end" ${FONT} font-size="13" fill="#50605B">${num(y0 + (y1 - y0) * t)}</text><text x="${px(x0 + (x1 - x0) * t)}" y="${H - B + 24}" text-anchor="middle" ${FONT} font-size="13" fill="#50605B">${num(x0 + (x1 - x0) * t)}</text>`).join("")}
${ys.map((y, i) => `<polyline points="${line(y.v)}" fill="none" stroke="${COLORS[i]}" stroke-width="2"/>`).join("\n")}
<text x="${(W + L - R) / 2}" y="${H - 12}" text-anchor="middle" ${FONT} font-size="14" fill="#50605B">${esc(c.x)}, ${rows.length} titik</text></svg>`;
}

/** Beberapa gambar dalam satu lembar, tanpa ngubah proporsinya. */
export async function contactSvg(images: { path: string; label: string }[], title: string, dir: string): Promise<string> {
  if (images.length > 24) throw new BadAction("Maksimal 24 gambar per lembar.");
  const cols = Math.min(images.length, images.length > 4 ? 4 : 2);
  const [cw, ch] = [420, 340];
  const cells = await Promise.all(images.map(async (img, i) => {
    const small = `${dir}/.kecil-${i}.png`;
    await exec(SIPS, ["-s", "format", "png", "-Z", "400", img.path, "--out", small]).catch(() => {
      throw new BadAction(`${img.label} bukan gambar yang bisa dibaca.`);
    });
    const data = await readFile(small);
    await rm(small);
    const [x, y] = [20 + (i % cols) * cw, 70 + Math.floor(i / cols) * ch];
    return `<image x="${x}" y="${y}" width="400" height="290" preserveAspectRatio="xMidYMid meet" href="data:image/png;base64,${data.toString("base64")}"/><text x="${x}" y="${y + 312}" ${FONT} font-size="15" fill="#17201D">${esc(img.label.slice(0, 50))}</text>`;
  }));
  const [W, H] = [cols * cw + 20, Math.ceil(images.length / cols) * ch + 80];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#fff"/><text x="20" y="42" ${FONT} font-size="22" fill="#17201D">${esc(title)}</text>${cells.join("")}</svg>`;
}
