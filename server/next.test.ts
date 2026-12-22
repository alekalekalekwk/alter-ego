import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { act, answer, brief, crit, fix, setup, stage, verdict } from "../fixtures/fake.ts";
import { needs, nextStep, type Task } from "../shared.ts";
import { WORKSPACE } from "./config.ts";
import { heicToJpeg, isHeic, saveImage } from "./images.ts";
import { intentOf, wantsOn } from "./intent.ts";
import { Store } from "./store.ts";
import { roomOf } from "./team.ts";

type S = ReturnType<typeof setup>;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const picture = () => saveImage(PNG, "image/png")!;
const asks = (s: S) => needs({ tasks: s.store.tasks(), actions: s.store.openActions(), activeTaskId: s.flow.state().activeTaskId });
const states = (s: S) => Object.fromEntries(Object.entries(s.team()).map(([k, v]) => [k, v.state]));
const IDLE = { chatgpt: "available", claude: "available", astra: "available", horror: "available", audio: "available" };
const last = (s: S, thread: string, kind: string) => s.store.events(thread).findLast((e) => e.kind === kind);
let n = 0;

/** Dua tahap: yang pertama lulus dengan bukti file, yang kedua gagal terus sampai jatahnya habis. */
function stuckTask(more: Parameters<typeof setup>[0] = {}, store?: Store) {
  const dir = `lanjut-${++n}`;
  mkdirSync(`${WORKSPACE}/${dir}`, { recursive: true });
  const s = setup({
    plan: (i) => (/Yang dibawa dari task sebelumnya/.test(i.context)
      ? brief([stage("sisa", "claude", { tools: ["files"], criteria: ["gerak"] })], [crit("ukuran"), crit("gerak")])
      : brief([stage("ukur", "claude", { tools: ["files"], criteria: ["ukuran"] }), stage("gerak", "claude", { tools: ["files"], criteria: ["gerak"], needs: ["ukur"] })], [crit("ukuran"), crit("gerak")])),
    work: (j) => (j.stage.id === "ukur" ? (writeFileSync(`${WORKSPACE}/${dir}/ukuran.txt`, "4 stud"), { files: [`${dir}/ukuran.txt`] }) : {}),
    review: (p) => (/Tahap "ukur"/.test(p) ? verdict("pass", [["ukuran", "pass"]]) : /Tahap "gerak"/.test(p) ? verdict("revise", [["gerak", "fail"]], [fix("gerak", "Kakinya masih geser")]) : verdict("pass", [["gerak", "pass"]])),
    ...more,
  }, store);
  return { s, file: `${WORKSPACE}/${dir}/ukuran.txt` };
}
async function cancelled(s: S) {
  const id = await s.begin("Benerin gerak monster");
  await s.until(id, "result_ready");
  s.flow.cancel(id);
  return id;
}

test("dua keputusan lama nggak bikin AI yang nganggur kelihatan sibuk, juga setelah restart", async () => {
  const db = `${mkdtempSync(`${tmpdir()}/duo-next-`)}/duo.db`;
  const s = setup({}, new Store(db));
  const one = s.flow.create(s.store.newThread("Papan", null).id, "papan");
  await s.until(one.id, "brief_ready");
  await s.until(await s.begin("bangku"), "result_ready");
  for (const x of [s, setup({}, new Store(db))]) {
    assert.deepEqual(states(x), IDLE);
    assert.deepEqual(asks(x).map((a) => a.group).sort(), ["brief", "result"]);
  }
});

test("mikir cuma waktu ngejawab, dan izin cuma dihitung selama prosesnya hidup", async () => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  const db = `${mkdtempSync(`${tmpdir()}/duo-next-`)}/duo.db`;
  const s = setup({
    chat: async () => (await wait, answer("ya")),
    plan: () => brief([stage("kode", "claude", { tools: ["studio_edit"] })]),
    work: async (_j, ctx) => (await ctx.act(act({ target: async () => ({ key: "x", label: "x" }) })), {}),
  }, new Store(db));
  const { threadId, done } = s.chat.send(null, "auto", "halo", []);
  assert.deepEqual([s.team().chatgpt!.state, s.team().chatgpt!.threadId], ["thinking", threadId]);
  open();
  await done;
  assert.equal(s.team().chatgpt!.state, "available");
  await s.begin();
  await s.pending();
  assert.equal(s.team().claude!.state, "permission");
  assert.deepEqual(asks(s).map((a) => a.group), ["permission"]);
  s.flow.shutdown();
  // Proses lain yang baca data yang sama lihat izin yang ketinggalan, tapi nggak ada yang mintanya lagi.
  const store = new Store(db);
  store.recover();
  const later = setup({}, store);
  later.flow.recover(later.ledger.recover());
  assert.deepEqual(states(later), IDLE);
  assert.deepEqual(asks(later).map((a) => [a.group, a.kind]), [["technical", "Berhenti sendiri"]]);
});

test("jeda lama nggak nempel ke peran yang udah ngerjain hal lain, dan tetap ada setelah restart", async () => {
  const db = `${mkdtempSync(`${tmpdir()}/duo-next-`)}/duo.db`;
  let hold: Promise<void> | null;
  let open!: () => void;
  hold = new Promise<void>((r) => (open = r));
  const s = setup({ plan: () => brief([stage("a", "claude"), stage("b", "claude", { needs: ["a"] })]), work: async () => (await hold, {}) }, new Store(db));
  const id = await s.begin();
  await s.wait(() => s.flow.state().run !== null, "jalan");
  s.flow.pause(id, true);
  open();
  hold = null;
  await s.until(id, "stopped");
  assert.equal(s.team().claude!.state, "paused");
  assert.equal(setup({}, new Store(db)).team().claude!.state, "paused");
  assert.equal(asks(s).length, 0);
  await new Promise((r) => setTimeout(r, 5));
  await s.until(await s.begin("yang lain"), "result_ready");
  assert.equal(s.team().claude!.state, "available");
});

test("arsip bukan persetujuan dan bukan pembatalan, dan nggak bisa buat yang lagi jalan", async () => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  const s = setup({ work: async () => (await wait, {}) });
  const id = await s.begin();
  await s.wait(() => s.flow.state().run !== null, "jalan");
  assert.throws(() => s.flow.archive(id, true), /masih jalan/);
  open();
  await s.until(id, "result_ready");
  assert.equal(asks(s).length, 1);
  s.flow.archive(id, true);
  const t = s.store.task(id)!;
  assert.deepEqual([t.state, t.decision, asks(s).length], ["result_ready", null, 0]);
  s.flow.archive(id, false);
  assert.equal(asks(s).length, 1);
  assert.equal(s.store.events(id).filter((e) => /arsip/.test(e.text)).length, 2);
  // Dikerjain lagi berarti keluar dari arsip.
  s.flow.archive(id, true);
  s.flow.revise(id, "sekalian warnanya");
  assert.equal(s.store.task(id)!.archivedAt, null);
  await s.until(id, "result_ready");
});

test("task dibatalkan dilanjutin sebagai task baru: bukti lama kebawa, izin dan persetujuan nggak", async () => {
  const { s, file } = stuckTask();
  const id = await cancelled(s);
  const before = JSON.stringify(s.store.task(id));
  const jobs = s.jobs.length;
  const [a, b] = await Promise.all([s.flow.continueAs(id, "Fokus ke kakinya"), s.flow.continueAs(id)]);
  assert.equal(a.task.id, b.task.id);
  const t = await s.until(a.task.id, "brief_ready");
  assert.deepEqual([(await s.flow.continueAs(id)).task.id, (await s.flow.continueAs(id)).made], [t.id, false]);
  assert.equal(s.store.tasks().length, 2);
  // Induknya nggak berubah, dan nggak ada yang jalan sebelum brief baru disetujuin.
  assert.equal(JSON.stringify(s.store.task(id)), before);
  assert.equal(s.jobs.length, jobs);
  assert.deepEqual([t.threadId, t.briefs[0]!.approvedAt, t.round, s.store.actions(t.id).length], [s.store.task(id)!.threadId, null, 0, 0]);
  assert.deepEqual([t.checks.ukuran!.status, t.checks.ukuran!.from, t.checks.gerak], ["pass", id, undefined]);
  assert.deepEqual(t.parent!.files.map((f) => [f.path.endsWith(file), f.state]), [[true, "same"]]);
  const { request, context } = s.plans.at(-1)!;
  assert.match(request, /^Fokus ke kakinya[\s\S]*Benerin gerak monster/);
  for (const want of [/Kakinya masih geser/, /\[ukuran\] Kriteria ukuran/, /ukuran\.txt \(masih sama, sha256/, /laporan ukur/, /izinnya nggak ikut kebawa/]) assert.match(context, want);
  s.flow.approveBrief(t.id, 1);
  const done = await s.until(t.id, "result_ready");
  assert.deepEqual(s.jobs.slice(jobs).map((j) => j.stage.id), ["sisa"]);
  assert.match(s.jobs.at(-1)!.prompt, /Dari task sebelumnya[\s\S]*Kakinya masih geser/);
  assert.deepEqual([done.checks.ukuran!.status, done.checks.gerak!.status], ["pass", "pass"]);
});

test("file lama yang berubah atau hilang bikin kriterianya harus diuji ulang", async () => {
  const { s, file } = stuckTask();
  const id = await cancelled(s);
  writeFileSync(file, "5 stud");
  const h = await s.flow.heritage(id);
  assert.deepEqual([h.files[0]!.state, h.passed[0]!.ok], ["changed", false]);
  assert.match(h.passed[0]!.why, /ukuran\.txt: Isinya udah beda/);
  writeFileSync(file, "4 stud");
  const { task } = await s.flow.continueAs(id);
  await s.until(task.id, "brief_ready");
  assert.equal(s.store.task(task.id)!.checks.ukuran!.status, "pass");
  // Berubah setelah brief ditulis, sebelum dikerjain.
  writeFileSync(file, "6 stud");
  let seen: Task | undefined;
  const was = s.jobs.push.bind(s.jobs);
  s.jobs.push = (...j) => ((seen = s.store.task(task.id)!), was(...j));
  s.flow.approveBrief(task.id, 1);
  await s.until(task.id, "result_ready");
  assert.deepEqual([seen!.checks.ukuran!.status, seen!.checks.ukuran!.stale], ["untested", true]);
});

test("kriteria yang dibawa nggak bisa diakalin: teks yang beda tetap harus punya tahap", async () => {
  const { s } = stuckTask({
    plan: (i) => (/Yang dibawa/.test(i.context) ? brief([stage("sisa", "claude", { criteria: ["gerak"] })], [{ ...crit("ukuran"), text: "Kriteria yang diubah" }, crit("gerak")])
      : brief([stage("ukur", "claude", { tools: ["files"], criteria: ["ukuran"] }), stage("gerak", "claude", { criteria: ["gerak"] })], [crit("ukuran"), crit("gerak")])),
  });
  const { task } = await s.flow.continueAs(await cancelled(s));
  assert.match((await s.until(task.id, "failed")).error!, /Kriteria tanpa tahap: ukuran/);
});

test("izin sensitif dan aksi berbayar nggak diwarisin, dan yang udah kejadian nggak bisa diulang", async () => {
  const got: { ok: boolean; note?: string }[] = [];
  const s = setup({
    plan: () => brief([stage("suara", "audio", { tools: ["audio"] })]),
    work: async (_j, ctx) => {
      const pay = act({ kind: "credit", tool: "gen", input: { prompt: "door" }, target: async () => ({ key: "e", label: "e" }) });
      got.push(await ctx.act(pay));
      if (got.at(-1)!.ok) ctx.done(pay.callId, true, "ok");
      else got.push(await ctx.act(act({ target: async () => ({ key: "s", label: "s" }) })));
      return {};
    },
  });
  const id = await s.begin();
  const [a] = await s.pending();
  await s.flow.decide(a!.id, a!.hash, true);
  await s.until(id, "result_ready");
  s.flow.cancel(id);
  const { task } = await s.flow.continueAs(id);
  await s.until(task.id, "brief_ready");
  assert.match(s.plans.at(-1)!.context, /Aksi nyata yang udah kejadian, jangan diulang/);
  s.flow.approveBrief(task.id, 1);
  // Edit Studio minta izin baru, sedangkan generate yang sama langsung ditolak.
  const [b] = await s.pending();
  assert.deepEqual([got[1]!.ok, b!.kind, b!.taskId], [false, "studio", task.id]);
  assert.match(got[1]!.note!, /task sebelumnya/);
  await s.flow.decide(b!.id, b!.hash, false);
  await s.until(task.id, "result_ready");
});

test("gas lanjut: tiap kondisi task punya jalan keluar, tanpa pesan error buntu", async () => {
  let status: "ready" | "unavailable" = "ready";
  let open: (() => void) | null = null;
  let wait: Promise<void> | null = null;
  const s: S = setup({
    status: (id) => (id === "claude" ? status : "ready"),
    chat: () => answer("Gue minta app lanjutin.", { control: { action: "resume", task: s.store.tasks()[0]!.id } }),
    work: async () => (await wait, {}),
  });
  const thread = s.store.newThread("Obrolan", null).id;
  const gas = (text = "gas lanjut") => s.chat.send(thread, "auto", text, []).done;

  wait = new Promise((r) => (open = r));
  const id = await s.begin("lampu", thread);
  await s.wait(() => s.flow.state().run?.kind === "work", "jalan");
  await gas();
  assert.match(last(s, thread, "status")!.text, /nggak dimulai dua kali[\s\S]*Claude lagi kerja/);
  assert.equal(s.jobs.length, 1);

  s.flow.stop(id);
  open!();
  wait = null;
  await s.wait(() => s.flow.state().activeTaskId === null, "berhenti");
  await gas();
  assert.match(last(s, thread, "status")!.text, /dilanjutin/);
  await s.until(id, "result_ready");
  await gas();
  assert.deepEqual(JSON.parse(last(s, thread, "intent")!.text).state, "result_ready");

  s.flow.cancel(id);
  await gas("dah coba lanjut lagi");
  assert.equal(JSON.parse(last(s, thread, "intent")!.text).state, "cancelled");
  assert.equal(s.store.tasks().length, 1);
  assert.doesNotMatch(s.store.events(thread).map((e) => e.text).join("\n"), /nggak bisa di-resume/);

  // Ketahan karena sambungan: dicek ulang dulu, dan baru jalan kalau udah beres.
  status = "unavailable";
  const two = await s.begin("pintu", thread);
  await s.until(two, "held");
  assert.equal(s.team().claude!.state, "offline");
  await gas();
  assert.match(JSON.parse(last(s, thread, "intent")!.text).note, /Masih ketahan/);
  assert.equal(s.store.task(two)!.state, "held");
  status = "ready";
  await gas();
  await s.until(two, "result_ready");
});

test("lanjut di chat Claude dijawab app langsung, dan id yang salah nggak bikin mentok", async () => {
  const s = setup({ chat: () => answer("oke", { control: { action: "resume", task: "ngawur" } }) });
  s.chat.rooms();
  const thread = s.store.newThread("Obrolan", null).id;
  const id = await s.begin("lampu", thread);
  await s.until(id, "result_ready");
  s.flow.cancel(id);
  await s.chat.send(roomOf("claude"), "auto", "gas lanjut bro", []).done;
  assert.equal(JSON.parse(last(s, roomOf("claude"), "intent")!.text).taskId, id);
  assert.equal(s.consults.length, 0);
  await s.chat.send(thread, "auto", "gas lanjut", []).done;
  assert.equal(JSON.parse(last(s, thread, "intent")!.text).taskId, id);
});

test("ChatGPT tahu isi antrean keputusan dan cara ngelanjutin tiap task", async () => {
  const s = setup();
  const here = s.store.newThread("Monster", null).id;
  const id = await s.begin("monster", here);
  await s.until(id, "result_ready");
  s.flow.cancel(id);
  const other = s.flow.create(s.store.newThread("Papan nama", null).id, "papan");
  await s.until(other.id, "brief_ready");
  await s.chat.send(here, "auto", "ini nunggu apa?", []).done;
  const { context } = s.chats.at(-1)!;
  assert.match(context, /bukan tanda ada AI yang lagi jalan:\n- Toko: brief v1 siap dicek, dari obrolan "Papan nama"/);
  assert.match(context, /Dibatalkan[\s\S]*Bisa dilanjutin sebagai task baru/);
});

test("batalin task nutup izin yang ketinggalan tanpa ngehapus catatannya", async () => {
  const s = setup();
  const id = await s.begin();
  await s.until(id, "result_ready");
  s.store.addAction({ id: "lama", taskId: id, threadId: "x", stage: "kode", briefVersion: 1, role: "claude", tool: "t", kind: "studio", claim: null, flags: [], target: null, cost: null, baseline: null, detail: "", hash: "h", duplicate: false, blocked: null, status: "pending", result: null, createdAt: 1, decidedAt: null, finishedAt: null });
  assert.equal(asks(s).filter((a) => a.group === "permission").length, 0);
  s.flow.cancel(id);
  assert.deepEqual([s.store.openActions().length, s.store.actions(id).find((a) => a.id === "lama")!.status, asks(s).length], [0, "cancelled", 0]);
});

test("ChatGPT dan peran yang ditanya nerima gambar yang sama, termasuk gambar dari pesan sebelumnya", async () => {
  let ask = true;
  const s = setup({ chat: () => (ask ? ((ask = false), answer("", { consult: { role: "astra", question: "Siluetnya gimana?" }, attach: [1] })) : answer("Kata Astra oke.")) });
  const [old, now, later] = [picture(), picture(), picture()];
  ask = false;
  const { threadId, done } = s.chat.send(null, "auto", "ini referensi", [old]);
  await done;
  ask = true;
  await s.chat.send(threadId, "auto", "minta Astra kritik ini", [now]).done;
  assert.deepEqual(s.chats[1]!.images, [now]);
  assert.match(s.chats[1]!.context, /\[1\] sebelumnya, bareng pesan "ini referensi"\n\[2\] di pesan ini/);
  assert.deepEqual(s.consults[0]!.images, [now, old]);
  assert.deepEqual(s.store.events(threadId).find((e) => e.meta?.type === "question")!.meta!.images, [now, old]);
  // Sesi yang sama nggak dikirimin gambar yang udah dia lihat.
  ask = true;
  await s.chat.send(threadId, "auto", "sekarang yang ini", [later]).done;
  assert.deepEqual(s.consults[1]!.images, [later]);
});

test("gambar di revisi sampai ke ChatGPT dan worker, sekali buat tiap sesi", async () => {
  const s = setup({ review: (p) => (/Owner minta perubahan/.test(p) ? verdict("revise", [["k1", "fail"]], [fix("kode")]) : verdict("pass")) });
  const [a, b] = [picture(), picture()];
  const { id } = s.flow.create(s.store.newThread("x", null).id, "lampu", [a]);
  await s.until(id, "brief_ready");
  s.flow.approveBrief(id, 1);
  await s.until(id, "result_ready");
  s.flow.revise(id, "samain kayak gambar", "auto", [b]);
  await s.until(id, "result_ready");
  assert.deepEqual(s.plans[0]!.images, [a]);
  assert.deepEqual(s.seen, [{ by: "claude", images: [a] }, { by: "review", images: [] }, { by: "review", images: [b] }, { by: "claude", images: [b] }, { by: "review", images: [] }]);
  assert.deepEqual(s.store.task(id)!.images, [a, b]);
});

test("arahan bergambar di chat Claude tetap bawa gambarnya waktu dipilih", async () => {
  const s = setup();
  s.chat.rooms();
  const id = await s.begin();
  await s.until(id, "result_ready");
  const p = picture();
  const room = roomOf("claude");
  await s.chat.send(room, "auto", "tolong ganti jadi kayak gini", [p]).done;
  assert.deepEqual(s.consults[0]!.images, [p]);
  s.chat.choose(room, s.store.events(room).find((e) => e.kind === "intent")!.id, "note");
  assert.deepEqual(s.store.task(id)!.images, [p]);
});

test("foto HEIC diubah di Mac ini, dan isi yang ngaku-ngaku ditolak", async () => {
  const dir = mkdtempSync(`${tmpdir()}/duo-heic-tes-`);
  writeFileSync(`${dir}/a.png`, Buffer.from(PNG, "base64"));
  execFileSync("/usr/bin/sips", ["-z", "64", "64", `${dir}/a.png`], { stdio: "ignore" });
  execFileSync("/usr/bin/sips", ["-s", "format", "heic", `${dir}/a.png`, "--out", `${dir}/a.heic`], { stdio: "ignore" });
  const heic = readFileSync(`${dir}/a.heic`);
  assert.ok(isHeic(heic));
  assert.deepEqual([...(await heicToJpeg(heic)).subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.equal(isHeic(Buffer.from(PNG, "base64")), false);
  await assert.rejects(heicToJpeg(Buffer.concat([heic.subarray(0, 24), Buffer.from("rusak")])), /rusak/);
});

test("perintah lanjut dibedain dari obrolan soal lanjut", () => {
  for (const t of ["gas lanjut", "dah coba lanjut lagi", "oke lanjut bro, app udah di update sesuai prompt kita tadi", "lanjutin dong"]) assert.ok(wantsOn(t), t);
  for (const t of ["jangan lanjut dulu", "kalau dilanjutin aman nggak?", "nanti aja lanjutnya", "lanjut nggak ya?", "halo", "belum usah lanjut"]) assert.ok(!wantsOn(t), t);
  for (const t of ["gas lanjut", "Lanjutin", "oke bro lanjut lagi", "terusin dong"]) assert.equal(intentOf(t), "continue", t);
  for (const t of ["lanjutin tapi warnanya ganti merah", "lanjutin tapi jangan sampai mana-mana"]) assert.equal(intentOf(t), "change", t);
  assert.ok(nextStep({ state: "cancelled", stages: [] } as unknown as Task).say.includes("task baru"));
});
