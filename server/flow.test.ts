import assert from "node:assert/strict";
import { test } from "node:test";
import { act, brief, crit, fix, setup, stage, verdict } from "../fixtures/fake.ts";
import { Store } from "./store.ts";

const hang = (_: unknown, ctx: { signal: AbortSignal }) => new Promise<never>((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("abort"))));

test("brief, tahap, review, dan cuma dua titik yang nunggu owner", async () => {
  const s = setup();
  const { id } = s.flow.create(s.store.newThread("a", null).id, "Bikin toko");
  await s.until(id, "brief_ready");
  assert.equal(s.jobs.length, 0);
  s.flow.approveBrief(id, 1);
  assert.throws(() => s.flow.approveBrief(id, 1), /sekarang .+\./);
  await s.until(id, "result_ready");
  s.flow.accept(id, "full");
  const t = await s.until(id, "done");
  assert.equal(t.checks.k1!.status, "pass");
  assert.match(s.store.decisions()[0]!.text, /diterima \(brief v1\)/);
});

test("brief versi lama nggak bisa disetujui", async () => {
  const s = setup();
  const { id } = s.flow.create(s.store.newThread("a", null).id, "x");
  await s.until(id, "brief_ready");
  s.flow.revise(id, "lebih kecil");
  const t = await s.until(id, "brief_ready");
  assert.equal(t.briefVersion, 2);
  assert.equal(t.briefs.length, 2);
  assert.throws(() => s.flow.approveBrief(id, 1), /berubah/);
});

test("tahap jalan urut sesuai dependensi, dan hasilnya diterusin otomatis", async () => {
  const s = setup({
    plan: () => brief([stage("pasang", "claude", { needs: ["model"], kind: "integration", criteria: ["k2"] }), stage("model", "astra", { tools: ["blender"] })], [crit("k1"), crit("k2")]),
    review: () => verdict("pass", [["k1", "pass"], ["k2", "pass"]]),
  });
  const id = await s.begin();
  await s.until(id, "result_ready");
  assert.deepEqual(s.jobs.map((j) => `${j.role.id}:${j.stage.id}`), ["astra:model", "claude:pasang"]);
  assert.equal(s.reviews.length, 2);
  assert.match(s.jobs[1]!.prompt, /laporan model/);
  assert.match(s.jobs[1]!.prompt, /Paket ini bukan izin/);
});

test("revisi ketiga berhenti dan balik ke owner", async () => {
  const s = setup({ review: () => verdict("revise", [["k1", "fail"]], [fix("kode")]) });
  const id = await s.begin();
  const t = await s.until(id, "result_ready");
  assert.equal(s.jobs.length, 3);
  assert.equal(t.round, 2);
  assert.match(s.jobs[1]!.prompt, /Brief perbaikan\n\nbenerin kode/);
  assert.equal(t.checks.k1!.status, "fail");
});

test("minta bukti nggak ngabisin jatah revisi, tapi tetap ada batasnya", async () => {
  const s = setup({ review: () => verdict("revise", [["k1", "untested"]], [{ stage: "kode", kind: "evidence", instruction: "rekam" }]) });
  const id = await s.begin();
  const t = await s.until(id, "result_ready");
  assert.equal(t.round, 0);
  assert.equal(s.jobs.length, 3);
  assert.equal(t.stages[0]!.attempt, 1);
});

test("koreksi tahap awal ngulang yang bergantung, dan bukti lamanya basi", async () => {
  let n = 0;
  const s = setup({
    plan: () => brief([stage("model", "astra"), stage("pasang", "claude", { needs: ["model"], criteria: ["k2"] })], [crit("k1"), crit("k2")]),
    review: () => (++n === 2 ? verdict("revise", [["k1", "fail"], ["k2", "pass"]], [fix("model")]) : verdict("pass", [["k1", "pass"], ["k2", "pass"]])),
  });
  const id = await s.begin();
  await s.until(id, "result_ready");
  assert.deepEqual(s.jobs.map((j) => j.stage.id), ["model", "pasang", "model", "pasang"]);
  assert.match(s.jobs[3]!.prompt, /Hasil tahap sebelumnya berubah/);
});

test("desain bisa diterima sambil nahan integrasi, dan bukanya harus lewat brief baru", async () => {
  const s = setup({
    plan: () => brief([stage("desain", "astra"), stage("pasang", "claude", { needs: ["desain"], kind: "integration" })]),
    review: () => verdict("owner", [["k1", "fail"]]),
  });
  const id = await s.begin();
  await s.until(id, "result_ready");
  assert.throws(() => s.flow.accept(id, "full"), /belum jalan: pasang/);
  s.flow.accept(id, "partial");
  const t = await s.until(id, "held");
  assert.deepEqual(t.stages.map((x) => x.status), ["done", "held"]);
  assert.equal(s.jobs.length, 1);
  assert.throws(() => s.flow.resume(id), /ditahan sama lu/);
  s.flow.revise(id, "benerin recovery");
  const next = await s.until(id, "brief_ready");
  assert.equal(next.briefVersion, 2);
  assert.equal(s.jobs.length, 1);
});

test("peran yang nggak nyambung ditahan jujur, dengan paket serah terima", async () => {
  let up = false;
  const s = setup({ plan: () => brief([stage("suara", "audio")]), status: () => (up ? "ready" : "unavailable") });
  const id = await s.begin();
  const t = await s.until(id, "held");
  assert.equal(t.stages[0]!.status, "blocked");
  assert.match(t.error!, /GPT Audio nggak nyambung. login dulu/);
  assert.equal(s.jobs.length, 0);
  up = true;
  s.flow.resume(id);
  await s.until(id, "result_ready");
});

test("rencana yang nggak masuk akal ditolak app", async () => {
  let n = 0;
  const s = setup({ plan: () => (n++ ? brief([stage("kode", "claude")]) : brief([stage("a", "claude", { needs: ["b"] }), stage("b", "hantu", { needs: ["a"], tools: ["blender"] })])) });
  const { id } = s.flow.create(s.store.newThread("a", null).id, "x");
  await s.until(id, "brief_ready");
  assert.match(s.plans[1]!.problems.join(" "), /"hantu" nggak ada.*muter/);
  const bad = setup({ plan: () => brief([]) });
  const t = bad.flow.create(bad.store.newThread("a", null).id, "x");
  assert.match((await bad.until(t.id, "failed")).error!, /nggak bisa dijalanin/);
});

test("maksimal satu tahap aktif lintas obrolan", async () => {
  let running = 0;
  let peak = 0;
  const s = setup({
    work: async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 4));
      running--;
      return {};
    },
  });
  const ids = await Promise.all(["a", "b", "c"].map((r) => s.begin(r)));
  for (const id of ids) await s.until(id, "result_ready");
  assert.equal(peak, 1);
  assert.equal(s.jobs.length, 3);
});

test("stop, lanjut, dan jeda di batas tahap", async () => {
  let first = true;
  const s = setup({ work: (j, ctx) => (first ? ((first = false), hang(j, ctx)) : {}) });
  const id = await s.begin();
  await s.wait(() => s.jobs.length === 1, "tahap jalan");
  s.flow.stop(id);
  assert.equal((await s.until(id, "stopped")).stages[0]!.attempt, 0);
  s.flow.resume(id);
  s.flow.pause(id, true);
  assert.equal((await s.until(id, "stopped")).resumeState, "reviewing");
  assert.match(s.jobs[1]!.prompt, /sempat kepotong/);
  s.flow.resume(id);
  await s.until(id, "result_ready");
});

test("revisi owner bisa diarahin otomatis atau ke satu peran", async () => {
  let owner = false;
  const s = setup({ review: (p) => (p.includes("Owner minta perubahan") ? ((owner = true), verdict("revise", [["k1", "fail"]], [fix("kode", "pelanin")])) : verdict("pass")) });
  const id = await s.begin();
  await s.until(id, "result_ready");
  s.flow.revise(id, "pintunya kecepetan");
  await s.until(id, "result_ready");
  assert.ok(owner);
  assert.match(s.jobs[1]!.prompt, /pelanin/);
  assert.match(s.jobs[1]!.prompt, /ini yang berlaku\n\n- pintunya kecepetan/);
  s.flow.revise(id, "langsung ke claude", "claude");
  await s.until(id, "result_ready");
  assert.match(s.jobs[2]!.prompt, /langsung ke claude/);
  assert.throws(() => s.flow.revise(id, "x", "astra"), /belum ngerjain/);
});

test("aksi yang hasilnya nggak pasti nahan task sampai owner ngecek", async () => {
  const s = setup({
    work: async (_j, ctx) => {
      assert.equal((await ctx.act(act())).ok, true);
      throw new Error("koneksi putus");
    },
  });
  const id = await s.begin();
  const [a] = await s.pending();
  await s.flow.decide(a!.id, a!.hash, true);
  await s.until(id, "reconcile");
  assert.equal(s.store.actions(id)[0]!.status, "unknown");
  assert.throws(() => s.flow.resume(id), /sekarang .+\./);
  s.flow.reconcile(a!.id, true);
  const t = await s.until(id, "stopped");
  assert.match(t.stages[0]!.note!, /udah jalan, jangan diulang/);
  assert.throws(() => s.flow.reconcile(a!.id, true), /udah dicek/);
});

test("app mati waktu aksi jalan: nggak diulang, izin yang nunggu hangus", async () => {
  const store = new Store(":memory:");
  const s = setup({ work: async (j, ctx) => (await ctx.act(act({ input: { n: 1 } })), void ctx.act(act({ input: { n: 2 } })), hang(j, ctx)) }, store);
  const id = await s.begin();
  const [a] = await s.pending();
  await s.flow.decide(a!.id, a!.hash, true);
  await s.wait(() => store.openActions().length === 2, "aksi kedua");
  // Proses baru dengan data yang sama.
  store.recover();
  const next = setup({}, store);
  next.flow.recover(next.ledger.recover());
  assert.deepEqual(store.actions(id).map((x) => x.status), ["unknown", "cancelled"]);
  assert.equal(store.task(id)!.state, "reconcile");
  await assert.rejects(next.flow.decide(a!.id, a!.hash, true), /nggak berlaku/);
  assert.equal(next.jobs.length, 0);
});

test("arahan waktu nolak sampai ke AI dan ke review", async () => {
  let got: unknown;
  const s = setup({ work: async (_j, ctx) => ((got = await ctx.act(act())), {}) });
  const id = await s.begin();
  const [a] = await s.pending();
  await s.flow.decide(a!.id, a!.hash, false, " taruh di ServerStorage ");
  await s.until(id, "result_ready");
  assert.deepEqual(got, { ok: false, note: "taruh di ServerStorage" });
  assert.match(s.reviews[0]!, /taruh di ServerStorage/);
  assert.match(s.reviews[0]!, /Tambah lampu: denied/);
});
