import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { test } from "node:test";
import { act, brief, setup, stage } from "../fixtures/fake.ts";
import { pathsOf } from "./access.ts";
import { WORKSPACE } from "./config.ts";
import { Store } from "./store.ts";

const folder = (files: Record<string, string> = {}) => {
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/duo-izin-`));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(`${dir}/${name}`.replace(/\/[^/]+$/, ""), { recursive: true });
    writeFileSync(`${dir}/${name}`, text);
  }
  return dir;
};
const files = ["files"] as const;
const read = (path: string, role = "claude", taskId: string | null = null) => ({ role, can: [...files], op: "read" as const, path, taskId });
const write = (path: string, role = "claude") => ({ ...read(path, role), op: "write" as const });

test("50 file di folder yang sama cukup satu izin, dan yang barengan digabung", async () => {
  const dir = folder(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`paket/f${i}.txt`, `${i}`])));
  const s = setup({
    work: async (_j, ctx) => {
      const all = await Promise.all(Array.from({ length: 50 }, (_, i) => ctx.file("Read", { file_path: `${dir}/paket/f${i}.txt` }, true)));
      assert.ok(all.every((a) => a?.ok));
      return {};
    },
  });
  const id = await s.begin();
  const [ask, ...more] = await s.pending();
  assert.equal(more.length, 0);
  assert.equal(ask!.folder!.files.length, 50);
  assert.equal(ask!.folder!.path, `${dir}/paket`);
  await assert.rejects(s.flow.decide(ask!.id, ask!.hash, true, "", { folder: { path: "/etc", term: "always", everyone: false } }), /nggak ada di pilihan/);
  await s.flow.decide(ask!.id, ask!.hash, true, "", { folder: { path: ask!.folder!.path, term: "always", everyone: false } });
  await s.until(id, "result_ready");
  assert.equal(s.store.actions().length, 1);
  await assert.rejects(s.flow.decide(ask!.id, ask!.hash, true), /udah/);
  // Peran lain nggak ikut kebuka.
  assert.equal(s.access.check(read(`${dir}/paket/f1.txt`, "horror")).verdict, "ask");
});

test("izin baca tahan restart, nolak nulis, dan pencabutan langsung kerasa", () => {
  const dir = folder({ "a.txt": "a", "sub/b.txt": "b" });
  const db = `${folder()}/duo.db`;
  const first = setup({}, new Store(db));
  first.access.add({ path: dir, level: "read", term: "always" });
  const sesi = folder({ "c.txt": "c" });
  first.access.add({ path: sesi, level: "read", term: "session" });
  const s = setup({}, new Store(db));
  assert.equal(s.access.check(read(`${dir}/sub/b.txt`)).verdict, "allow");
  const no = s.access.check(write(`${dir}/a.txt`));
  assert.ok(no.verdict === "deny" && /cuma boleh dibaca/.test(no.why));
  s.access.revoke(s.access.rules().find((r) => r.path === dir)!.id);
  assert.equal(s.access.check(read(`${dir}/a.txt`)).verdict, "deny");
  assert.deepEqual(s.access.readable("claude", null).filter((p) => p === dir), []);
});

test("symlink, rahasia, folder sistem, dan path aneh ditolak", () => {
  const out = folder({ "rahasia.txt": "x" });
  const dir = folder({ "a.txt": "a", ".env": "K=1", "kunci.pem": "x" });
  symlinkSync(`${out}/rahasia.txt`, `${dir}/pintas.txt`);
  symlinkSync(out, `${dir}/luar`);
  const s = setup();
  s.access.add({ path: dir, level: "write", term: "always" });
  for (const p of [`${dir}/pintas.txt`, `${dir}/luar/rahasia.txt`, `${dir}/luar/baru.txt`, `${dir}/.env`, `${dir}/kunci.pem`, `${homedir()}/.ssh/id_rsa`, "/etc/passwd", `${homedir()}/Library/x`]) assert.equal(s.access.check(read(p)).verdict, "deny", p);
  assert.notEqual(s.access.check(read(`${dir}/../${out.split("/").pop()}/rahasia.txt`)).verdict, "allow");
  for (const p of ["/", homedir(), `${homedir()}/.ssh`, "/usr"]) assert.throws(() => s.access.add({ path: p, level: "read", term: "always" }));
});

test("izin dikunci ke peran, level, dan Vault tetap baca doang", () => {
  const vault = folder({ "03 Todo.md": "x" });
  const dir = folder({ "ada.txt": "a", "dalam/x.txt": "x" });
  const s = setup({ sources: [{ label: "Vault", path: vault, vault: true }] });
  s.access.add({ path: dir, level: "create", term: "always", roles: ["claude"], deep: false });
  assert.equal(s.access.check(read(`${dir}/ada.txt`, "astra")).verdict, "ask");
  assert.equal(s.access.check(write(`${dir}/baru.txt`)).verdict, "allow");
  assert.equal(s.access.check(write(`${dir}/ada.txt`)).verdict, "ask");
  assert.equal(s.access.check(read(`${dir}/dalam/x.txt`)).verdict, "ask");
  // Izin nulis nggak nambah kemampuan peran yang nggak punya tool file.
  assert.equal(s.access.check({ ...write(`${dir}/baru.txt`), can: [] }).verdict, "deny");
  assert.throws(() => s.access.add({ path: vault, level: "write", term: "always" }), /Vault/);
  s.access.add({ path: vault, level: "read", term: "always" });
  assert.equal(s.access.check(write(`${vault}/03 Todo.md`)).verdict, "deny");
});

test("tiap peran punya izinnya sendiri di folder yang sama, dan nggak saling nimpa", () => {
  const dir = folder({ "a.txt": "a", "khusus/b.txt": "b" });
  const s = setup();
  s.access.add({ path: dir, level: "write", term: "always", roles: ["claude"] });
  s.access.add({ path: dir, level: "read", term: "always", roles: ["astra"] });
  assert.equal(s.access.check(write(`${dir}/a.txt`)).verdict, "allow");
  assert.equal(s.access.check(read(`${dir}/a.txt`, "astra")).verdict, "allow");
  assert.equal(s.access.check(read(`${dir}/a.txt`, "horror")).verdict, "ask");
  // Folder khusus tetap ketutup buat peran lain walau induknya kebuka, dan cuma bisa dibuka di folder itu sendiri.
  s.access.add({ path: `${dir}/khusus`, level: "read", term: "always", roles: ["claude"] });
  assert.equal(s.access.check(read(`${dir}/khusus/b.txt`, "astra")).verdict, "ask");
  assert.deepEqual(s.access.choices(`${dir}/khusus/b.txt`, "astra").map((o) => o.path), [`${dir}/khusus`]);
  assert.equal(s.access.sandbox("astra", null, [])[`${dir}/khusus`], "deny");
  s.access.change(s.access.rules().find((r) => r.path === dir && r.roles![0] === "claude")!.id, { roles: ["horror"] });
  assert.equal(s.access.check(read(`${dir}/a.txt`)).verdict, "ask");
  assert.equal(s.access.check(read(`${dir}/a.txt`, "astra")).verdict, "allow");
});

test("izin buat satu task nggak kepakai di task lain", () => {
  const dir = folder({ "a.txt": "a" });
  const s = setup();
  const th = s.store.newThread("x", null).id;
  const [a, b] = [s.flow.create(th, "satu"), s.flow.create(th, "dua")];
  s.access.add({ path: dir, level: "read", term: "task", taskId: a.id });
  assert.equal(s.access.check({ ...read(`${dir}/a.txt`), taskId: a.id }).verdict, "allow");
  assert.equal(s.access.check({ ...read(`${dir}/a.txt`), taskId: b.id }).verdict, "ask");
});

test("izin folder nggak ngebuka aksi sensitif", async () => {
  const dir = folder({ "a.txt": "a" });
  const s = setup({
    plan: () => brief([stage("kode", "claude", { tools: ["files", "studio_edit"] })]),
    work: async (_j, ctx) => {
      for (const kind of ["studio", "upload", "credit", "play", "save"] as const) void ctx.act(act({ kind, callId: kind, target: async () => ({ key: "x", label: "x" }), ...(kind === "credit" && { cost: async () => ({ credits: 1, label: "1" }) }) }));
      await new Promise((r) => ctx.signal.addEventListener("abort", r));
      return {};
    },
  });
  s.access.add({ path: dir, level: "write", term: "always" });
  const id = await s.begin();
  assert.deepEqual((await s.pending(5)).map((a) => a.kind).sort(), ["credit", "play", "save", "studio", "upload"]);
  s.flow.stop(id);
});

test("folder yang ditolak nggak ditanyain lagi di task yang sama", async () => {
  const dir = folder({ "a.txt": "a", "b.txt": "b" });
  const notes: (string | undefined)[] = [];
  const s = setup({ work: async (_j, ctx) => {
    for (const f of ["a", "b"]) notes.push((await ctx.file("Read", { file_path: `${dir}/${f}.txt` }, true))?.note);
    return {};
  } });
  const id = await s.begin();
  const [ask] = await s.pending();
  await s.flow.decide(ask!.id, ask!.hash, false);
  await s.until(id, "result_ready");
  assert.equal(s.store.actions().length, 1);
  assert.match(notes[1]!, /udah nolak/);
});

test("hasil yang udah diterima tetap minta izin sebelum ditimpa", async () => {
  writeFileSync(`${WORKSPACE}/final.txt`, "v1");
  const s = setup({ work: () => ({ files: ["final.txt"] }) });
  const id = await s.begin();
  await s.until(id, "result_ready");
  assert.equal(s.access.check(write(`${WORKSPACE}/final.txt`)).verdict, "allow");
  s.flow.accept(id, "full");
  assert.equal(s.access.check(write(`${WORKSPACE}/final.txt`)).verdict, "ask");
});

test("obrolan bisa baca folder yang diizinin, tapi nggak bisa minta izin", async () => {
  const dir = folder({ "a.txt": "a" });
  const got: unknown[] = [];
  const s = setup({ chat: async (_i, ctx) => {
    got.push((await ctx.file("Read", { file_path: `${dir}/a.txt` }, true))?.ok, (await ctx.file("Write", { file_path: `${WORKSPACE}/x` }, true))?.ok);
    return { reply: "ok", title: null, topic: null, consult: null, task: null, decisions: [], art_direction: null };
  } });
  await s.chat.send(null, "auto", "baca itu", []).done;
  s.access.add({ path: dir, level: "read", term: "always" });
  await s.chat.send(null, "auto", "baca itu", []).done;
  assert.deepEqual(got, [false, false, true, false]);
  assert.equal(s.store.openActions().length, 0);
});

test("sandbox Codex cuma ngebuka folder yang diizinin buat peran itu", () => {
  const [a, b] = [folder({ "a.txt": "a" }), folder({ "sub/b.txt": "b" })];
  const s = setup();
  s.access.add({ path: a, level: "read", term: "always", roles: ["claude"] });
  s.access.add({ path: b, level: "read", term: "always" });
  s.access.add({ path: `${b}/sub`, level: "none", term: "always" });
  const box = s.access.sandbox("astra", null, []);
  assert.equal(box[a], undefined);
  assert.equal(box[b], "read");
  assert.equal(box[`${b}/sub`], "deny");
  assert.equal(box[":root"], undefined);
  assert.ok(Object.values(box).every((v) => v !== "write"));
});

test("sumber penolakan dibedain di pesan error", async () => {
  const s = setup();
  const dir = folder({ "a.txt": "a" });
  assert.match(s.access.explain("astra", null, `cat: ${dir}/a.txt: Operation not permitted`)!, /Sandbox Codex/);
  s.access.add({ path: dir, level: "read", term: "always" });
  assert.match(s.access.explain("astra", null, `cat: ${dir}/a.txt: Operation not permitted`)!, /macOS nolak/);
  assert.equal((await s.access.probe(dir)).state, "ok");
  assert.equal((await s.access.probe(`${dir}/hilang`)).state, "missing");
  assert.deepEqual(s.store.accessLog().slice(0, 1).map((e) => e.by), ["macos"]);
});

test("path tool Claude kebaca bener, termasuk pola yang keluar folder", () => {
  assert.deepEqual(pathsOf("Read", { file_path: "~/x/a.txt" })!.paths, [`${realpathSync(homedir())}/x/a.txt`]);
  assert.deepEqual(pathsOf("Glob", { pattern: "/a/b/**/*.md" })!.paths, ["/a/b"]);
  assert.ok(pathsOf("Glob", { pattern: "../../**/*.md" })!.paths.includes(realpathSync(WORKSPACE).replace(/\/[^/]+\/[^/]+$/, "")) || pathsOf("Glob", { pattern: "../../**" })!.paths.some((p) => !p.startsWith(WORKSPACE)));
  assert.equal(pathsOf("mcp__Roblox_Studio__execute_luau", {}), null);
  assert.equal(readFileSync(`${WORKSPACE}/final.txt`, "utf8"), "v1");
});
