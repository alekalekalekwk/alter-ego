/**
 * Rakit "Duo Studio.app" dari Electron, server, dan UI, lalu pasang ke /Applications.
 * File besar dikloning (APFS), jadi hampir nggak makan tempat tambahan.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { build } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = `${ROOT}/dist/Duo Studio.app`;
/** Lokasi lain bisa dikasih buat nyoba dulu sebelum dipasang: node desktop/build.mjs "/path/Duo Studio.app" */
const TARGET = process.argv[2] ?? "/Applications/Duo Studio.app";
const ID = "id.duostudio.app";
const require = createRequire(`${ROOT}/package.json`);
const run = (cmd, ...args) => execFileSync(cmd, args.map(String), { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
const clone = (from, to) => run("cp", "-Rc", from, to);
const plist = (file, key, value) => run("plutil", "-replace", key, "-string", value, file);

rmSync(`${ROOT}/dist`, { recursive: true, force: true });
mkdirSync(`${ROOT}/dist`);
clone(`${dirname(require.resolve("electron/package.json"))}/dist/Electron.app`, OUT);

const res = `${OUT}/Contents/Resources`;
const info = `${OUT}/Contents/Info.plist`;
run("mv", `${OUT}/Contents/MacOS/Electron`, `${OUT}/Contents/MacOS/Duo Studio`);
for (const key of ["CFBundleName", "CFBundleDisplayName", "CFBundleExecutable"]) plist(info, key, "Duo Studio");
plist(info, "CFBundleIdentifier", ID);
plist(info, "CFBundleIconFile", "duo.icns");
for (const [where, name] of [["Documents", "Dokumen"], ["Desktop", "Desktop"], ["Downloads", "Unduhan"]]) plist(info, `NS${where}FolderUsageDescription`, `Buat baca catatan proyek dan nampilin gambar dari folder ${name} yang lu pilih.`);
rmSync(`${res}/default_app.asar`, { force: true });
rmSync(`${res}/electron.icns`, { force: true });

// Integritas asar dicatat di Info.plist, padahal app ini pakai folder biasa.
try {
  run("plutil", "-remove", "ElectronAsarIntegrity", info);
} catch {}

mkdirSync(`${res}/app`);
for (const f of ["main.mjs", "preload.cjs"]) cpSync(`${ROOT}/desktop/${f}`, `${res}/app/${f}`);
writeFileSync(`${res}/app/package.json`, JSON.stringify({ name: "duo-studio", productName: "Duo Studio", version: JSON.parse(readFileSync(`${ROOT}/package.json`, "utf8")).version, main: "main.mjs" }));

await build({
  entryPoints: [`${ROOT}/server/index.ts`],
  outfile: `${res}/server.mjs`,
  bundle: true, platform: "node", format: "esm", target: "node24", logLevel: "warning",
  banner: { js: `import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);` },
});
run("pnpm", "exec", "vite", "build", "web", "--logLevel", "warn");
cpSync(`${ROOT}/web/dist`, `${res}/web`, { recursive: true });

const sdk = createRequire(require.resolve("@anthropic-ai/claude-agent-sdk"));
clone(sdk.resolve(`@anthropic-ai/claude-agent-sdk-darwin-${process.arch}/claude`), `${res}/claude`);

const set = `${ROOT}/dist/duo.iconset`;
mkdirSync(set);
run("python3", `${ROOT}/desktop/icon.py`, `${ROOT}/dist/icon.png`);
for (const size of [16, 32, 128, 256, 512]) {
  run("sips", "-z", size, size, `${ROOT}/dist/icon.png`, "--out", `${set}/icon_${size}x${size}.png`);
  run("sips", "-z", size * 2, size * 2, `${ROOT}/dist/icon.png`, "--out", `${set}/icon_${size}x${size}@2x.png`);
}
run("iconutil", "-c", "icns", set, "-o", `${res}/duo.icns`);

// Tanda tangan lokal: cukup buat Mac ini. Program Claude dibiarin pakai tanda tangan aslinya.
run("codesign", "--force", "--sign", "-", "--identifier", ID, OUT);
run("codesign", "--verify", OUT);

if (existsSync(TARGET)) {
  const id = run("plutil", "-extract", "CFBundleIdentifier", "raw", `${TARGET}/Contents/Info.plist`).trim();
  if (id !== ID) throw new Error(`${TARGET} bukan buatan skrip ini, jadi nggak ditimpa.`);
  rmSync(TARGET, { recursive: true });
}
renameSync(OUT, TARGET);
rmSync(`${ROOT}/dist`, { recursive: true });
console.log(`Terpasang di ${TARGET}`);
