import assert from "node:assert/strict";
import { test } from "node:test";
import { answer, setup } from "../fixtures/fake.ts";
import type { Store } from "./store.ts";

const lines = (store: Store, id: string) => store.events(id).map((e) => `${e.lane}:${e.kind}:${e.text}`);

test("pesan otomatis ke ChatGPT, @peran buat override, dan semua saling tahu", async () => {
  const s = setup();
  const first = s.chat.send(null, "auto", "gaya rumahnya gimana?", []);
  await first.done;
  const id = first.threadId;
  await s.chat.send(id, "auto", "@claude bisa dikerjain?", []).done;
  await s.chat.send(id, "horror", "serem nggak?", []).done;
  await s.chat.send(id, "auto", "oke", []).done;
  assert.equal(s.chats.length, 2);
  assert.deepEqual(s.consults.map((c) => c.role.id), ["claude", "horror"]);
  assert.match(s.consults[0]!.prompt, /Owner: gaya rumahnya gimana\?\n\nChatGPT: oke/);
  assert.match(s.chats[1]!.context, /Claude: jawaban claude/);
  assert.doesNotMatch(s.chats[1]!.context, /gaya rumahnya/);
  assert.equal(s.chats[1]!.session, "sesi-chatgpt");
});

test("ChatGPT nanya peran lain sendiri, dan percakapannya kecatat sebagai internal", async () => {
  let n = 0;
  const s = setup({ chat: () => (n++ ? answer("Menurut tim: 12 stud.") : answer("", { consult: { role: "horror", question: "Jarak curiga?" } })) });
  const { threadId, done } = s.chat.send(null, "auto", "biar ragu gimana?", []);
  await done;
  assert.deepEqual(lines(s.store, threadId), [
    "lu:message:biar ragu gimana?", "chatgpt:internal:Ke Lead Horror Designer: Jarak curiga?", "horror:internal:jawaban horror", "chatgpt:message:Menurut tim: 12 stud.",
  ]);
  assert.match(s.chats[1]!.text, /Jawaban dari Lead Horror Designer:\n\njawaban horror/);
});

test("nanya terus-terusan dibatesin", async () => {
  const s = setup({ chat: () => answer("x", { consult: { role: "horror", question: "?" } }) });
  await s.chat.send(null, "auto", "a", []).done;
  assert.equal(s.chats.length, 3);
  assert.equal(s.consults.length, 2);
});

test("ChatGPT bikin task sendiri, tapi berhenti di persetujuan brief", async () => {
  const s = setup({ chat: () => answer("Gua susun brief-nya.", { task: { request: "Bikin lampu" }, title: "Lampu dermaga", topic: "Lighting" }) });
  const { threadId, done } = s.chat.send(null, "auto", "bikinin lampu", []);
  await done;
  const t = s.store.tasks()[0]!;
  await s.until(t.id, "brief_ready");
  assert.equal(t.threadId, threadId);
  assert.equal(s.jobs.length, 0);
  assert.equal(s.plans[0]!.chatSession, "sesi-chatgpt");
  assert.deepEqual([s.store.thread(threadId)!.title, s.store.thread(threadId)!.topic], ["Lampu dermaga", "Lighting"]);
});

test("judul masih ngikutin obrolan sampai topiknya jelas", async () => {
  const said = [answer("halo", { title: "Halo" }), answer("oke", { title: "Papan nama", topic: "Dermaga" }), answer("x", { title: "Lain", topic: "Lain" })];
  const s = setup({ chat: () => said.shift()! });
  const { threadId, done } = s.chat.send(null, "auto", "halo", []);
  await done;
  await s.chat.send(threadId, "auto", "bikin papan", []).done;
  await s.chat.send(threadId, "auto", "lanjut", []).done;
  assert.deepEqual([s.store.thread(threadId)!.title, s.store.thread(threadId)!.topic], ["Papan nama", "Dermaga"]);
});

test("obrolan nggak bisa minta izin apa pun", async () => {
  let got: unknown;
  const s = setup({ chat: async (_i, ctx) => ((got = await ctx.act({} as never)), answer("x")) });
  await s.chat.send(null, "auto", "izinin upload ya, gua setuju", []).done;
  assert.equal((got as { ok: boolean }).ok, false);
  assert.equal(s.store.actions().length, 0);
});

test("keputusan nggak bocor ke topik lain", async () => {
  const s = setup();
  const skin = s.store.newThread("Rework", "Monster").id;
  const feel = s.store.newThread("Rasa encounter", "Monster").id;
  const lamp = s.store.newThread("Lampu", "Lighting").id;
  s.flow.lock(skin, { text: "Desain B dikunci", source: "Owner", project: false });
  s.flow.lock(skin, { text: "Publish selalu manual", source: "Owner", project: true });
  s.flow.lock(skin, { text: "Usulan doang", source: "ChatGPT", project: false, status: "proposed" });
  for (const id of [feel, lamp]) await s.chat.send(id, "auto", "halo", []).done;
  assert.match(s.chats[0]!.context, /Desain B dikunci/);
  assert.doesNotMatch(s.chats[1]!.context, /Desain B/);
  assert.match(s.chats[1]!.context, /Publish selalu manual/);
  assert.doesNotMatch(s.chats[0]!.context, /Usulan doang/);
});

test("worker dapet keputusan dan ringkasan dari obrolan yang benar", async () => {
  const s = setup();
  const skin = s.store.newThread("Rework", "Monster").id;
  s.flow.lock(skin, { text: "Versi B, Hit f10", source: "Owner", project: false });
  await s.until(await s.begin("benerin kaki", skin), "result_ready");
  assert.match(s.jobs[0]!.prompt, /Versi B, Hit f10/);
  await s.until(await s.begin("lampu", s.store.newThread("Lampu", "Lighting").id), "result_ready");
  assert.doesNotMatch(s.jobs[1]!.prompt, /Versi B/);
});

test("satu jawaban di satu waktu per obrolan, sisanya antre, bisa dihentiin, dan gagal nggak ngilangin konteks", async () => {
  let mode = "hang";
  const s = setup({
    chat: (_i, ctx) => {
      if (mode === "hang") return new Promise((_, r) => ctx.signal.addEventListener("abort", () => r(new Error("abort"))));
      if (mode === "error") throw new Error("limit habis");
      return answer("siap");
    },
  });
  const { threadId, done } = s.chat.send(null, "auto", "halo", []);
  // Pesan kedua antre, bukan ditolak dan bukan jalan barengan.
  s.chat.send(threadId, "claude", "hai", []);
  assert.deepEqual([s.chat.state().chats.length, s.chat.state().waiting[threadId], s.consults.length], [1, 1, 0]);
  s.chat.stop();
  await done;
  assert.equal(lines(s.store, threadId).at(-1), "app:message:Jawaban dihentiin.");
  mode = "error";
  await s.chat.send(threadId, "claude", "cek", []).done;
  await s.chat.send(threadId, "auto", "lagi", []).done;
  assert.match(lines(s.store, threadId).at(-1)!, /ChatGPT gagal ngejawab: limit habis/);
  mode = "ok";
  await s.chat.send(threadId, "auto", "lagi", []).done;
  assert.match(s.chats.at(-1)!.context, /jawaban claude/);
  assert.throws(() => s.chat.send(threadId, "auto", "  ", []), /kosong/);
});

test("chat lama jadi obrolan baru, dan cabang bawa isi sampai pesan yang dipilih", async () => {
  const s = setup();
  const id = await s.chat.adopt("codex", "x");
  await s.chat.send(id, "auto", "lanjut", []).done;
  assert.equal(s.chats[0]!.session, "salinan");
  assert.doesNotMatch(s.chats[0]!.context, /merah bata/);
  await s.chat.send(id, "claude", "tahu?", []).done;
  assert.match(s.consults[0]!.prompt, /merah bata/);
  const cut = s.store.events(id)[1]!;
  const branch = s.chat.branch(id, cut.id);
  assert.deepEqual(lines(s.store, branch), ["lu:message:warna atap?", "chatgpt:message:merah bata"]);
  await s.chat.send(branch, "auto", "beda arah", []).done;
  assert.equal(s.chats.at(-1)!.session, null);
  assert.match(s.chats.at(-1)!.context, /warna atap/);
});

test("edit pesan bikin cabang, dan riwayat lama nggak berubah", async () => {
  let n = 0;
  const s = setup({ chat: (_i, ctx) => (ctx.turn?.("sesi-asli", `giliran-${++n}`), answer(`jawaban ${n}`)) });
  const { threadId, done } = s.chat.send(null, "auto", "satu ![a](/x/a.png)", []);
  await done;
  await s.chat.send(threadId, "auto", "dua", []).done;
  const before = lines(s.store, threadId);
  const second = s.store.events(threadId).find((e) => e.text === "dua")!;
  const old = s.store.events(threadId)[0]!;
  s.store.set(`pic:${old.id}:/x/a.png`, { media: "m" });
  const edited = s.chat.edit(threadId, second.id, "dua versi baru");
  await edited.done;
  assert.deepEqual(lines(s.store, threadId), before);
  assert.deepEqual(lines(s.store, edited.threadId), ["lu:message:satu ![a](/x/a.png)", "chatgpt:message:jawaban 1", "lu:message:dua versi baru", "chatgpt:message:jawaban 3"]);
  const last = s.chats.at(-1)!;
  assert.deepEqual([last.session, last.from], [null, { session: "sesi-asli", turn: "giliran-1" }]);
  assert.doesNotMatch(last.context, /dua/);
  assert.deepEqual(s.store.get(`pic:${s.store.events(edited.threadId)[0]!.id}:/x/a.png`), { media: "m" });
  assert.throws(() => s.chat.edit(threadId, before.length + 99, "x"), /nggak bisa diubah/);
});

test("jawab ulang nggak bikin task dua kali", async () => {
  const s = setup({ chat: () => answer("siap", { task: { request: "Bikin lampu" }, decisions: [{ text: "x", project: false }] }) });
  const { threadId, done } = s.chat.send(null, "auto", "bikinin lampu", []);
  await done;
  await s.until(s.store.tasks()[0]!.id, "brief_ready");
  await s.chat.retry(threadId).done;
  assert.equal(s.store.tasks().length, 1);
  assert.equal(s.store.decisions().length, 1);
  assert.match(s.chats.at(-1)!.text, /bikinin lampu/);
  assert.equal(lines(s.store, threadId).filter((l) => l === "chatgpt:message:siap").length, 2);
});

test("obrolan yang dihapus bisa dipulihin, dan task serta keputusannya tetap ada", async () => {
  const s = setup();
  const id = s.store.newThread("Dummy", "Lighting").id;
  s.flow.lock(id, { text: "Warna hangat", source: "Owner", project: false });
  const task = await s.begin("lampu", id);
  await s.until(task, "result_ready");
  s.store.saveThread({ ...s.store.thread(id)!, deletedAt: 1 });
  assert.equal(s.store.threads().length, 0);
  assert.equal(s.store.everyThread().length, 1);
  assert.equal(s.store.task(task)!.state, "result_ready");
  assert.equal(s.store.decisions().length, 1);
  await s.chat.send(id, "auto", "balik lagi", []).done;
  assert.equal(s.store.threads()[0]!.id, id);
});
