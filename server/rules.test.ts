import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { brief, crit, stage, verdict } from "../fixtures/fake.ts";
import type { Artifact, Stage, Task } from "../shared.ts";
import { search } from "./app.ts";
import { partialReply, readCredits } from "./director.ts";
import { settle } from "./evidence.ts";
import { mergeRoles, Roles } from "./roles.ts";
import { Store } from "./store.ts";
import { callStudio, parseTarget } from "./studio.ts";

const shot = (kind: Artifact["kind"], attempt = 1) => ({ kind, stage: "a", attempt }) as Artifact;
const taskWith = (evidence: Parameters<typeof crit>[1], artifacts: Artifact[] = []): Task => {
  const b = brief([stage("a", "claude")], [crit("k1", evidence)]);
  return { brief: b, briefVersion: 1, stages: b.stages.map((s): Stage => ({ ...s, status: "review", attempt: 1, report: "", note: null, session: null })), artifacts, checks: {} } as unknown as Task;
};
const judged = (t: Task, actions: Parameters<typeof settle>[3] = []) =>
  settle(t, t.stages[0]!, { ...verdict("pass"), stage: "a", attempt: 1, at: 1, selfReview: false }, actions).checks[0]!;

test("lulus cuma kalau bukti yang sesuai beneran ada", () => {
  assert.equal(judged(taskWith("file")).status, "pass");
  assert.equal(judged(taskWith("visual")).status, "untested");
  assert.equal(judged(taskWith("visual", [shot("image")])).status, "pass");
  assert.equal(judged(taskWith("visual", [shot("image", 0)])).status, "untested");
  assert.match(judged(taskWith("motion", [shot("image")])).note, /Screenshot nggak cukup/);
  assert.equal(judged(taskWith("motion", [shot("video")])).status, "pass");
  assert.equal(judged(taskWith("human", [shot("video")])).status, "untested");
  assert.equal(judged(taskWith("audio", [shot("audio")])).status, "untested");
});

test("bukti Play harus dari aksi yang tercatat selesai", () => {
  const play = (status: string) => [{ kind: "play", status, briefVersion: 1, stage: "a" }] as never;
  assert.equal(judged(taskWith("runtime", [shot("video")])).status, "untested");
  assert.equal(judged(taskWith("runtime"), play("denied")).status, "untested");
  assert.equal(judged(taskWith("runtime"), play("done")).status, "pass");
});

test("penilaian owner nggak ditimpa AI, dan gagal nggak bisa lolos diam-diam", () => {
  const t = taskWith("human");
  t.checks = { k1: { criterion: "k1", status: "fail", note: "nggak serem", by: "lu", at: 0 } };
  const r = settle(t, t.stages[0]!, { ...verdict("pass"), stage: "a", attempt: 1, at: 1, selfReview: false }, []);
  assert.equal(r.checks[0]!.note, "nggak serem");
  assert.equal(r.verdict, "owner");
});

test("peran bisa ditambah dan diganti dari konfigurasi tanpa restart", () => {
  const dir = mkdtempSync(`${tmpdir()}/duo-peran-`);
  const path = `${dir}/roles.json`;
  try {
    const roles = new Roles(path);
    assert.deepEqual(roles.all().map((r) => r.id), ["chatgpt", "claude", "astra", "horror", "audio"]);
    writeFileSync(path, JSON.stringify([{ id: "ui", name: "UI Designer", title: "HUD", via: "codex", can: ["studio_read"] }, { id: "horror", off: true }, { id: "astra", via: null }]));
    assert.deepEqual(roles.all().map((r) => r.id), ["chatgpt", "claude", "astra", "audio", "ui"]);
    assert.equal(roles.get("astra")!.via, null);
    writeFileSync(path, "{rusak");
    roles.all();
    assert.match(roles.error!, /nggak dipakai/);
    assert.equal(roles.all().length, 5);
  } finally {
    rmSync(dir, { recursive: true });
  }
  assert.throws(() => mergeRoles([{ id: "xx", name: "X", via: "codex", can: ["studio_edit"] }]), /nggak didukung/);
  assert.throws(() => mergeRoles([{ id: "chatgpt", off: true }]), /harus tetap ChatGPT/);
  assert.throws(() => mergeRoles([{ id: "app", name: "X" }]));
});

test("target Studio dibaca dari daftar place, dan berubah kalau mode-nya berubah", () => {
  const list = (mode: string) => JSON.stringify({ studios: [{ id: "s1", mode, name: "Danau (placeId: 123)", placeId: 123, universeId: 9 }] });
  const edit = parseTarget(list("Edit"), "s1", "Edit");
  assert.equal(edit.label, "Danau · Edit · place 123");
  assert.notEqual(edit.key, parseTarget(list("Play"), "s1", "Edit").key);
  assert.throws(() => parseTarget(list("Edit"), "s2", "Edit"), /nggak kebuka/);
});

test("pembaca Studio ngomong MCP lewat stdio", async () => {
  const fake = `const r=require("readline").createInterface({input:process.stdin});r.on("line",l=>{const m=JSON.parse(l);if(m.id===1)console.log(JSON.stringify({jsonrpc:"2.0",id:1,result:{}}));if(m.id===2)console.log(JSON.stringify({jsonrpc:"2.0",id:2,result:{content:[{type:"text",text:m.params.name}]}}))})`;
  assert.deepEqual(await callStudio("list_roblox_studios", {}, process.execPath, ["-e", fake]), { text: "list_roblox_studios", error: false });
  await assert.rejects(callStudio("script_read", {}, process.execPath, ["-e", ""]), /berhenti/);
  await assert.rejects(callStudio("script_read", {}, "/nggak/ada"), /nggak bisa dijalanin/);
});

test("biaya cuma diambil dari angka yang jelas soal kredit", () => {
  assert.equal(readCredits({ estimate: { credits: 120, credits_remaining: 9000 } }), 120);
  assert.equal(readCredits("This will cost about 1,250 credits."), 1250);
  assert.equal(readCredits('{"duration": 3}'), null);
  assert.equal(readCredits("needs_confirmation"), null);
});

test("cari judul, isi pesan, id task, dan nama aset", () => {
  const store = new Store(":memory:");
  const t = store.newThread("Rework 02", "Monster");
  store.addEvent({ taskId: t.id, lane: "lu", kind: "message", text: "kaki kanan geser 100%" });
  store.save({ id: "ab12", threadId: t.id, title: "Bangku", artifacts: [{ name: "assets/bangku.glb" }], createdAt: 1 } as never);
  for (const q of ["rework", "monst", "kaki kanan", "ab12", "bangku.glb", "100%"]) assert.equal(search(store, q).length, 1, q);
  assert.equal(search(store, "0_").length, 0);
});

test("jawaban yang belum selesai ditulis tetap kebaca", () => {
  const full = JSON.stringify({ reply: 'Baris "satu"\n![a](/x/é.png) 👋', title: null });
  for (let i = 0; i <= full.length; i++) assert.ok('Baris "satu"\n![a](/x/é.png) 👋'.startsWith(partialReply(full.slice(0, i))));
  assert.equal(partialReply(full), 'Baris "satu"\n![a](/x/é.png) 👋');
  assert.equal(partialReply("lagi baca file"), "");
});
