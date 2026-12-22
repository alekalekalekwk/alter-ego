import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { fixPaths, refsIn } from "../refs.ts";
import { DATA, WORKSPACE } from "./config.ts";
import { choices, imageType, Pictures } from "./pictures.ts";
import { Store } from "./store.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const base = realpathSync(mkdtempSync(`${tmpdir()}/duo-gambar-`));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
function setup(text: (dir: string) => string, get?: typeof fetch) {
  const dir = `${base}/${++n}`;
  mkdirSync(dir);
  const store = new Store(":memory:");
  const pics = new Pictures(store, () => {}, get);
  const add = (t: string) => store.addEvent({ taskId: "o", lane: "chatgpt", kind: "message", text: t }).id;
  return { dir, store, pics, add, id: add(text(dir)) };
}

test("path dengan spasi, kurung, dan huruf khusus tetap kebaca", () => {
  const cases: [string, string][] = [
    ["![a](/Users/x/Hasil Akhir (final).png)", "/Users/x/Hasil Akhir (final).png"],
    ["![a](</Users/x/a b.jpg>)", "/Users/x/a b.jpg"],
    ['![a](/Users/x/été #1 & 100%.jpg "judul")', "/Users/x/été #1 & 100%.jpg"],
    ["![a](assets/b 1/c.webp)", "assets/b 1/c.webp"],
    ["![a](file:///Users/x/a%20b.gif)", "file:///Users/x/a%20b.gif"],
    ["![a [b]](https://x.id/a.png)".replace("[b]", "\\[b\\]"), "https://x.id/a.png"],
  ];
  for (const [md, to] of cases) assert.deepEqual(refsIn(md), [{ image: true, to }], md);
  assert.equal(refsIn("![1](/a/1 x.png) teks ![2](/a/2 x.png)\n![3](/a/3.png)").length, 3);
  assert.deepEqual(refsIn("[Buka](/Users/x/Review Baru.html)"), [{ image: false, to: "/Users/x/Review Baru.html" }]);
  for (const code of ["`![a](/x y.png)`", "```md\n![a](/x y.png)\n```", "~~~\n![a](/x y.png)"]) {
    assert.equal(fixPaths(code), code);
    assert.deepEqual(refsIn(code), []);
  }
});

test("folder harus diizinin dulu, dan yang udah tampil tetap ada walau file-nya hilang", async () => {
  const { dir, store, pics, id } = setup((d) => `![a](${d}/Hasil Akhir (1).png)`);
  const src = `${dir}/Hasil Akhir (1).png`;
  assert.equal((await pics.state(id, src)).state, "missing");
  writeFileSync(src, PNG);
  const locked = await pics.state(id, encodeURI(src));
  assert.ok(locked.state === "locked" && locked.folders[0]!.path === dir);
  await assert.rejects(pics.allow(id, src, "/"), /nggak bisa diizinin/);
  await assert.rejects(pics.allow(id, src, base.split("/").slice(0, 3).join("/")), /nggak bisa diizinin/);
  await pics.allow(id, src, dir);
  const ready = await pics.state(id, src);
  assert.ok(ready.state === "ready" && ready.name === "Hasil Akhir (1).png");
  assert.deepEqual(readFileSync(`${DATA}/media/${ready.media}`), PNG);
  renameSync(src, `${dir}/pindah.png`);
  // Proses baru dengan data yang sama.
  assert.equal((await new Pictures(store).state(id, src)).state, "ready");
  pics.revoke(dir);
  assert.deepEqual(pics.folders(), []);
});

test("alamat yang nggak ada di pesan ditolak, termasuk yang cuma ada di dalam kode", async () => {
  const { dir, pics, id, add } = setup((d) => `![a](${d}/a.png)`);
  await assert.rejects(pics.state(id, "/etc/passwd"), /nggak ada di pesannya/);
  await assert.rejects(pics.state(id, `${dir}/../a.png`), /nggak ada di pesannya/);
  await assert.rejects(pics.state(add("`![a](/etc/hosts)`"), "/etc/hosts"), /nggak ada di pesannya/);
  await assert.rejects(pics.state(999, `${dir}/a.png`));
  await assert.rejects(pics.reveal(id, "/etc/passwd"), /nggak ada di pesannya/);
});

test("symlink keluar folder, isi palsu, dan izin macOS yang ditolak", async () => {
  const { dir, pics, add, id } = setup((d) => `![a](${d}/dalam/a.png)`);
  mkdirSync(`${dir}/dalam`);
  mkdirSync(`${dir}/luar`);
  writeFileSync(`${dir}/dalam/a.png`, PNG);
  writeFileSync(`${dir}/luar/rahasia.png`, PNG);
  symlinkSync(`${dir}/luar/rahasia.png`, `${dir}/dalam/link.png`);
  writeFileSync(`${dir}/dalam/palsu.png`, "<svg onload=alert(1)>");
  writeFileSync(`${dir}/dalam/kunci.png`, PNG);
  chmodSync(`${dir}/dalam/kunci.png`, 0);
  await pics.allow(id, `${dir}/dalam/a.png`, `${dir}/dalam`);
  const at = async (p: string) => pics.state(add(`![a](${p})`), p);
  const link = await at(`${dir}/dalam/link.png`);
  assert.ok(link.state === "blocked" && /jalan pintas ke luar/.test(link.why));
  assert.equal((await at(`${dir}/dalam/../luar/rahasia.png`)).state, "locked");
  const fake = await at(`${dir}/dalam/palsu.png`);
  assert.ok(fake.state === "blocked" && /bukan PNG/.test(fake.why));
  assert.equal((await at(`${dir}/dalam/kunci.png`)).state, "denied");
});

test("folder rahasia dan sistem nggak pernah ditawarin", () => {
  const home = process.env.HOME!;
  for (const p of ["/etc/a.png", "/System/a/b.png", `${home}/a.png`, `${home}/.ssh/a.png`, `${home}/Library/X/a.png`, `${home}/Documents/.rahasia/a.png`]) assert.deepEqual(choices(p), [], p);
  assert.deepEqual(choices(`${home}/Documents/Codex/x/a.png`), [`${home}/Documents/Codex/x`, `${home}/Documents/Codex`]);
  assert.deepEqual(choices(`${home}/Downloads/a.png`), [`${home}/Downloads`]);
});

test("path relatif dibaca dari folder project tanpa izin tambahan", async () => {
  writeFileSync(`${WORKSPACE}/uji gambar.png`, PNG);
  const { pics, id } = setup(() => "![a](./uji gambar.png)");
  assert.equal((await pics.state(id, "./uji gambar.png")).state, "ready");
});

test("gambar dari web nunggu izin per situs, dan nggak bisa dibelokin ke jaringan lokal", async () => {
  const asked: string[] = [];
  const get = (async (u: URL) => {
    asked.push(u.href);
    if (u.pathname === "/belok") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/a.png" } });
    if (u.pathname === "/pindah") return new Response(null, { status: 302, headers: { location: "https://cdn.contoh.id/a.png" } });
    return new Response(PNG);
  }) as unknown as typeof fetch;
  const { pics, add } = setup(() => "", get);
  const at = async (u: string) => {
    const id = add(`![a](${u})`);
    return { id, now: await pics.state(id, u) };
  };
  const first = await at("https://contoh.id/a.png");
  assert.deepEqual(first.now, { state: "remote", host: "contoh.id" });
  assert.equal(asked.length, 0);
  pics.allowHost(first.id, "https://contoh.id/a.png");
  assert.equal((await pics.state(first.id, "https://contoh.id/a.png")).state, "ready");
  await pics.state(first.id, "https://contoh.id/a.png");
  assert.equal(asked.length, 1);
  assert.equal((await at("https://contoh.id/pindah")).now.state, "ready");
  assert.equal((await at("https://contoh.id/belok")).now.state, "blocked");
  for (const u of ["http://contoh.id/a.png", "https://127.0.0.1/a.png", "https://localhost/a.png", "https://router.local/a.png", "https://contoh.id:8443/a.png"]) assert.equal((await at(u)).now.state, "blocked", u);
});

test("jenis gambar dilihat dari isinya", () => {
  assert.equal(imageType(PNG), "png");
  assert.equal(imageType(Buffer.from("GIF89a....")), "gif");
  assert.equal(imageType(Buffer.from("RIFF1234WEBPVP8 ")), "webp");
  assert.equal(imageType(Buffer.from("<svg>")), null);
});
