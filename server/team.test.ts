import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { act, answer, brief, fix, setup, stage, verdict } from "../fixtures/fake.ts";
import { WORKSPACE } from "./config.ts";
import { intentOf } from "./intent.ts";
import { Store } from "./store.ts";
import { roomOf } from "./team.ts";

type S = ReturnType<typeof setup>;
const room = (s: S, role: string) => s.store.room(role, roomOf(role));
const gate = () => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
};

test("alur dua peran: penugasan, koreksi, dan hasil masuk ke chat peran yang benar", async () => {
  const [one, two] = [gate(), gate()];
  let round = 0;
  const s = setup({
    chat: () => answer("Gue kasih ke Claude.", { task: { request: "bikin lampu" } }),
    plan: () => brief([stage("kode", "claude", { tools: ["files"] }), stage("model", "astra", { needs: ["kode"], tools: ["blender"] })]),
    work: async (j, ctx) => {
      ctx.log("progress", JSON.stringify([{ text: "Baca baseline", status: "done" }, { text: "Nulis kode", status: "active" }]));
      ctx.log("tool", "Read a.luau", { id: "x" });
      if (j.stage.id === "kode" && !round++) await one.wait;
      if (j.stage.id === "model") await two.wait;
      return {};
    },
    review: () => (round === 1 ? verdict("revise", [["k1", "fail"]], [fix("kode", "Rapihin namanya")]) : verdict("pass")),
  });
  s.chat.rooms();
  const main = s.chat.main();
  await s.chat.send(main, "auto", "bikinin lampu dong", []).done;
  const id = s.store.tasks()[0]!.id;
  await s.until(id, "brief_ready");
  assert.equal(s.team().claude!.state, "available");
  s.flow.approveBrief(id, 1);
  await s.wait(() => s.flow.state().run?.role === "claude", "Claude jalan");
  assert.deepEqual([s.team().claude!.state, s.team().astra!.state, s.team().chatgpt!.state], ["working", "available", "available"]);

  // Pindah chat dan ngobrol nggak ngehentiin worker, dan status dijawab dari catatan app.
  const before = s.consults.length + s.chats.length;
  await s.chat.send(roomOf("claude"), "auto", "Bro udah sampai mana?", []).done;
  const status = room(s, "claude").findLast((e) => e.kind === "status")!;
  assert.match(status.text, /Claude lagi kerja[\s\S]*● Nulis kode/);
  assert.equal(s.consults.length + s.chats.length, before);
  assert.equal(s.flow.state().run?.role, "claude");

  one.open();
  await s.wait(() => s.flow.state().run?.role === "astra", "Astra jalan");
  assert.equal(s.team().astra!.state, "working");
  assert.notEqual(s.team().claude!.state, "working");
  two.open();
  await s.until(id, "result_ready");

  const claude = room(s, "claude").filter((e) => e.meta && e.taskId === id);
  const types = claude.filter((e) => ["assignment", "correction", "result", "review"].includes(e.meta!.type)).map((e) => `${e.meta!.from}>${e.meta!.to}:${e.meta!.type}`);
  assert.deepEqual(types, ["chatgpt>claude:assignment", "claude>chatgpt:result", "chatgpt>claude:review", "chatgpt>claude:correction", "claude>chatgpt:result", "chatgpt>claude:review"]);
  for (const e of claude.filter((x) => ["assignment", "correction", "result"].includes(x.meta!.type))) {
    assert.deepEqual([e.meta!.taskId, e.meta!.stage, e.meta!.threadId, e.meta!.status], [id, "kode", main, "delivered"]);
  }
  // Nggak ada kerjaan worker yang nyasar ke chat utama atau dilabelin ChatGPT.
  assert.ok(s.store.events(main).every((e) => !["tool", "progress", "run"].includes(e.kind)));
  assert.ok(room(s, "astra").every((e) => e.meta?.stage !== "kode"));
  assert.ok(claude.filter((e) => ["progress", "step"].includes(e.meta!.type)).every((e) => e.lane === "claude"));
  assert.ok(s.store.coordination(main).length >= 8);
  // Laporan lengkap sampai ke ChatGPT lewat backend.
  assert.match(s.reviews[0]!, /laporan kode/);
});

test("status Working cuma ada selama eksekusinya hidup", async () => {
  const db = `${mkdtempSync(`${tmpdir()}/duo-tim-`)}/duo.db`;
  const g = gate();
  const s = setup({ work: () => g.wait.then(() => ({})) }, new Store(db));
  const id = await s.begin();
  await s.wait(() => s.team().claude!.state === "working", "working");
  // App lain yang ngebuka data yang sama lihat task "working", tapi nggak ada prosesnya.
  const t = s.store.task(id)!;
  const other = setup({}, new Store(db));
  assert.equal(t.state, "working");
  assert.notEqual(other.team().claude!.state, "working");
  g.open();
  await s.until(id, "result_ready");
});

test("satu izin yang sama di semua tampilan, dan cuma jalan sekali", async () => {
  let ran = 0;
  const s = setup({
    plan: () => brief([stage("kode", "claude", { tools: ["studio_edit"] })]),
    work: async (_j, ctx) => {
      const req = act({ target: async () => ({ key: "x", label: "x" }) });
      if ((await ctx.act(req)).ok) ran++, ctx.done(req.callId, true, "ok");
      return {};
    },
  });
  const id = await s.begin();
  const [a] = await s.pending();
  assert.equal(room(s, "claude").find((e) => e.kind === "permit")!.text, a!.id);
  assert.deepEqual([s.team().claude!.state, s.team().chatgpt!.state], ["permission", "available"]);
  const both = await Promise.allSettled([s.flow.decide(a!.id, a!.hash, true), s.flow.decide(a!.id, a!.hash, true)]);
  assert.deepEqual(both.map((b) => b.status).sort(), ["fulfilled", "rejected"]);
  await s.until(id, "result_ready");
  assert.equal(ran, 1);
});

test("arahan ke worker yang sibuk nunggu pilihan owner, dan ChatGPT ikut dikasih tahu", async () => {
  const g = gate();
  const s = setup({ work: () => g.wait.then(() => ({})) });
  s.chat.rooms();
  const id = await s.begin();
  await s.wait(() => s.flow.state().run !== null, "jalan");
  const claude = roomOf("claude");
  await s.chat.send(claude, "auto", "Tolong ganti warnanya jadi merah", []).done;
  const card = s.store.events(claude).find((e) => e.kind === "intent")!;
  assert.deepEqual(s.store.task(id)!.ownerNotes, []);
  s.chat.choose(claude, card.id, "note");
  assert.throws(() => s.chat.choose(claude, card.id, "scope"), /udah dijawab/);
  assert.deepEqual(s.store.task(id)!.ownerNotes, ["Tolong ganti warnanya jadi merah"]);
  assert.equal(s.store.tasks().length, 1);
  await s.chat.send(null, "auto", "gimana menurut lu?", []).done;
  assert.match(s.chats.at(-1)!.context, /Catatan owner lewat Claude.*merah/);
  // Isi obrolan biasa di chat Claude nggak ikut kebawa.
  assert.doesNotMatch(s.chats.at(-1)!.context, /jawaban claude/);
  g.open();
  await s.until(id, "result_ready");
});

test("perubahan scope nunggu langkah selesai, lalu balik ke brief yang harus disetujui", async () => {
  const g = gate();
  const s = setup({ work: () => g.wait.then(() => ({})) });
  s.chat.rooms();
  const id = await s.begin();
  await s.wait(() => s.flow.state().run !== null, "jalan");
  s.flow.rescope(id, "Sekalian pintunya", "claude");
  assert.equal(s.store.task(id)!.state, "working");
  g.open();
  const t = await s.until(id, "brief_ready");
  assert.equal(t.briefVersion, 2);
  assert.match(s.plans.at(-1)!.request, /Sekalian pintunya/);
});

test("ngobrol sama ChatGPT waktu worker jalan nggak mulai produksi kedua", async () => {
  const g = gate();
  let most = 0;
  let live = 0;
  const s = setup({ work: async () => (live++, (most = Math.max(most, live)), await g.wait, live--, {}), chat: () => answer("siap", { task: { request: "yang lain" } }) });
  const id = await s.begin();
  await s.wait(() => s.flow.state().run !== null, "jalan");
  await s.chat.send(null, "auto", "sekalian bikin yang lain", []).done;
  assert.equal(s.store.tasks().length, 2);
  assert.equal(s.plans.length, 1);
  g.open();
  await s.until(id, "result_ready");
  assert.equal(most, 1);
});

test("jeda dan lanjut lewat ChatGPT: jalan kalau owner emang nyuruh, selain itu nunggu klik", async () => {
  const g = gate();
  let action: "pause" | "resume" = "pause";
  const s = setup({ work: () => g.wait.then(() => ({})), chat: () => answer("oke", { control: { action, task: s.store.tasks()[0]!.id } }) });
  const id = await s.begin();
  await s.wait(() => s.flow.state().run !== null, "jalan");
  const { threadId, done } = s.chat.send(null, "auto", "pause dulu Claude", []);
  await done;
  assert.equal(s.store.task(id)!.pauseNext, true);
  assert.match(s.store.events(threadId).at(-1)!.text, /Jeda diminta/);
  g.open();
  await s.until(id, "stopped");
  action = "resume";
  assert.equal(s.team().claude!.state, "paused");
  // ChatGPT minta lanjut, padahal owner cuma nanya. Nggak boleh jalan sendiri.
  await s.chat.send(threadId, "auto", "kalau dilanjutin aman nggak?", []).done;
  assert.equal(s.store.task(id)!.state, "stopped");
  s.chat.choose(threadId, s.store.events(threadId).findLast((e) => e.kind === "intent")!.id, "resume");
  await s.until(id, "result_ready");
});

test("restart: riwayat peran, hubungan task, dan status tetap ada, eksekusi nggak diulang", async () => {
  const db = `${mkdtempSync(`${tmpdir()}/duo-tim-`)}/duo.db`;
  const first = setup({ work: (_j, ctx) => (ctx.log("tool", "Read a"), new Promise((_, no) => ctx.signal.addEventListener("abort", () => no(new Error("abort"))))) }, new Store(db));
  first.chat.rooms();
  const id = await first.begin();
  await first.wait(() => first.flow.state().run !== null, "jalan");
  first.flow.shutdown();
  const store = new Store(db);
  store.recover();
  const s = setup({}, store);
  s.flow.recover(s.ledger.recover());
  s.chat.rooms();
  assert.equal(s.store.task(id)!.state, "stopped");
  assert.equal(s.team().claude!.state, "available");
  assert.ok(room(s, "claude").some((e) => e.meta?.type === "assignment" && e.meta.taskId === id));
  assert.equal(s.jobs.length, 0);
  assert.equal(s.store.threads().filter((t) => t.role === "claude").length, 1);
});

test("badge cuma buat hasil, izin, dan masalah, bukan tiap tool", async () => {
  writeFileSync(`${WORKSPACE}/lampu.txt`, "x");
  const s = setup({ work: (_j, ctx) => (["a", "b", "c"].forEach((x) => ctx.log("tool", `Read ${x}`)), { files: ["lampu.txt"] }) });
  s.chat.rooms();
  await s.until(await s.begin(), "result_ready");
  assert.equal(s.team().claude!.unread, 1);
  s.store.set(`seen:${roomOf("claude")}`, s.store.lastEvent());
  assert.equal(s.team().claude!.unread, 0);
  assert.equal(s.store.events(s.store.tasks()[0]!.id).find((e) => e.meta?.type === "result")!.meta!.artifacts.length, 1);
});

test("peran baru dari konfigurasi langsung punya chat, dan yang belum nyambung jujur", () => {
  const s = setup({ status: (id) => (id === "audio" ? "unavailable" : "ready") });
  s.chat.rooms();
  assert.deepEqual(s.store.threads().map((t) => t.role).filter(Boolean).sort(), ["astra", "audio", "claude", "horror"]);
  assert.equal(s.team().audio!.state, "offline");
});

test("maksud pesan ditebak hati-hati", () => {
  for (const [text, want] of [
    ["Bro udah sampai mana?", "status"], ["progresnya gimana", "status"], ["Coba kasih gua preview model terakhir.", "preview"], ["pause dulu Claude", "stop"], ["stop", "stop"],
    ["Tolong ganti warnanya", "change"], ["kenapa lampunya diganti?", "talk"], ["menurut lu bagus nggak?", "talk"], ["halo", "talk"], ["lanjutin tapi jangan sampai mana-mana", "change"],
  ] as const) assert.equal(intentOf(text), want, text);
});
