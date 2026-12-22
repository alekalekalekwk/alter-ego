import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { type RunRecord, rungs, stateLabel, type VerifySpec } from "../shared.ts";
import { act, brief, crit, fix, setup, stage, verdict } from "../fixtures/fake.ts";
import type { RunContext } from "./agents.ts";
import { WORKSPACE } from "./config.ts";
import { Store } from "./store.ts";
import { csvProblems } from "./verify.ts";

const work = realpathSync(WORKSPACE);
let n = 0;
const project = (files: Record<string, string>) => {
  const dir = `proyek${++n}`;
  for (const [name, text] of Object.entries(files)) {
    const path = `${work}/${dir}/${name}`;
    mkdirSync(path.replace(/\/[^/]+$/, ""), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
};
const spec = (more: Partial<VerifySpec>): VerifySpec => ({ type: "csv", file: null, rows: null, key: [], numeric: [], limits: [], phase: null, op: null, ...more });
const runs = (more = {}) => stage("kode", "claude", { tools: ["files", "run"], ...more });
type S = ReturnType<typeof setup>;
const allow = async (s: S, term: "once" | "task" | "project" = "task") => {
  const [a] = await s.pending();
  await s.flow.decide(a!.id, a!.hash, true, "", { run: term });
  return a!;
};
const last = (s: S, id: string): RunRecord => s.store.runs(id)[0]!;

const SUITE = `import csv, os
out = os.environ["DUO_OUT"]
with open(os.path.join(out, "hasil.csv"), "w", newline="") as f:
    w = csv.writer(f); w.writerow(["kasus", "fase", "error"])
    for i in range(20):
        w.writerow([i, i / 7, i * 0.001]); print(f"PROGRESS {i + 1}/20")
`;

test("tes Python jalan beneran, hasilnya balik ke worker dan ChatGPT, dan CSV-nya dicek app", async () => {
  const dir = project({ "tes/suite.py": SUITE });
  let text = "";
  const s = setup({
    plan: () => brief([runs({ criteria: ["k1", "k2", "k3"], runs: ["python"] })], [
      { ...crit("k1"), verify: spec({ type: "run", op: "python" }) }, { ...crit("k2"), verify: spec({ file: `${dir}/keluar/hasil.csv`, rows: 20, key: ["kasus"], numeric: ["error"], limits: [{ column: "error", min: 0, max: 0.05 }], phase: { column: "fase", decimals: 6 } }) },
      { ...crit("k3"), verify: spec({ type: "backup" }) },
    ]),
    work: async (_j, ctx) => {
      assert.match(await ctx.operate!({ op: "backup", paths: [`${dir}/tes`] }), /LOLOS/);
      text = await ctx.operate!({ op: "python", script: `${dir}/tes/suite.py`, output: `${dir}/keluar` });
      return {};
    },
    review: () => verdict("pass", [["k1", "pass"], ["k2", "pass"], ["k3", "pass"]]),
  });
  const id = await s.begin();
  const ask = await allow(s);
  assert.equal(ask.kind, "run");
  assert.deepEqual(ask.run!.terms, ["once", "task"]);
  const t = await s.until(id, "result_ready");
  assert.match(text, /LOLOS[\s\S]*hasil\.csv/);
  const r = last(s, id);
  assert.deepEqual([r.status, r.exit, r.progress?.done, r.outputs.length], ["passed", 0, 20, 1]);
  assert.ok(r.startedAt && r.endedAt && r.scriptHash && r.runtime);
  assert.deepEqual(Object.values(t.proofs!).map((p) => p.state), ["verified", "verified", "verified"], JSON.stringify(t.proofs));
  assert.deepEqual(rungs(t, "k2"), ["reported", "available", "verified", "reviewed"]);
  assert.match(s.reviews[0]!, /suite\.py \(python/);
  assert.match(s.reviews[0]!, /\[k2\] terbukti/);
  const b = s.store.backups(id).find((x) => !x.auto)!;
  assert.ok(b.verifiedAt && b.files.length === 1);
});

test("dependency hilang bikin Terblokir tanpa makan jatah revisi, dan nggak muter", async () => {
  const dir = project({ "suite.py": "import paket_yang_nggak_ada\n" });
  const s = setup({ plan: () => brief([runs()]), work: async (_j, ctx) => (await ctx.operate!({ op: "python", script: `${dir}/suite.py` }), {}) });
  const id = await s.begin();
  await allow(s);
  let t = await s.until(id, "held");
  assert.equal(last(s, id).status, "technical");
  assert.deepEqual([t.round, t.evidenceRound, t.techRound, t.block?.cause, t.stages[0]!.status], [0, 0, 1, "dependency", "blocked"]);
  assert.equal(stateLabel(t, { activeTaskId: null, run: null }), "Terblokir");
  assert.equal(s.reviews.length, 0);
  s.flow.resume(id);
  await s.wait(() => s.store.task(id)!.techRound === 2, "kendala kedua");
  t = await s.until(id, "held");
  assert.deepEqual([t.block!.count, t.round], [2, 0]);
});

test("runtime yang nggak ada ketahuan sebelum model dipanggil", async () => {
  const s = setup({ runtimes: { luau: [] } });
  const id = await s.begin();
  await s.until(id, "result_ready");
  const jobs = s.jobs.length;
  const t = s.store.task(id)!;
  s.store.save({ ...t, state: "stopped", resumeState: "working", stages: [{ ...t.stages[0]!, status: "pending", tools: ["files", "run"], runs: ["luau"] }] });
  s.flow.resume(id);
  const held = await s.until(id, "held");
  assert.equal(s.jobs.length, jobs);
  assert.equal(held.block!.cause, "preflight");
  assert.equal(held.preflight!.kode!.rows.find((r) => r.id === "luau")!.state, "missing");
  assert.equal(held.preflight!.kode!.rows.find((r) => r.id === "write")!.state, "ok");
  assert.equal(held.round, t.round);
});

test("rencana yang butuh alat yang nggak ada dibalikin ke ChatGPT", async () => {
  const s = setup({ runtimes: { luau: [] }, plan: (i) => brief([runs({ runs: i.problems.length ? ["python"] : ["luau"] })]) });
  const t = await s.until(s.flow.create(s.store.newThread("x", null).id, "tes").id, "brief_ready");
  assert.match(s.plans[1]!.problems.join(" "), /butuh tes luau/);
  assert.match(s.plans[0]!.context, /run \(Python siap/);
  assert.deepEqual(t.stages[0]!.runs, ["python"]);
});

test("izin ditolak nggak dicoba ulang sendiri", async () => {
  const dir = project({ "a.py": "print(1)" });
  const s = setup({ plan: () => brief([runs()]), work: async (_j, ctx) => (await ctx.operate!({ op: "python", script: `${dir}/a.py` }), {}) });
  const id = await s.begin();
  const [a] = await s.pending();
  await s.flow.decide(a!.id, a!.hash, false);
  const t = await s.until(id, "held");
  assert.deepEqual([t.block!.cause, s.store.actions().length, s.jobs.length, t.round], ["denied", 1, 1, 0]);
});

test("izin nempel ke versi script, dan perubahan satu file bantu pun minta izin lagi", async () => {
  const dir = project({ "a.py": "import bantu\nprint(bantu.x)", "bantu.py": "x = 1" });
  let ctx!: RunContext;
  const s = setup({ plan: () => brief([runs()]), work: async (_j, c) => ((ctx = c), new Promise((_, no) => c.signal.addEventListener("abort", () => no(new Error("abort"))))) });
  const id = await s.begin();
  await s.wait(() => !!ctx, "worker");
  const go = () => ctx.operate!({ op: "python", script: `${dir}/a.py` });
  const one = go();
  assert.equal((await allow(s)).run!.changed, false);
  assert.match(await one, /LOLOS/);
  assert.match(await go(), /LOLOS/);
  assert.equal(s.store.actions().length, 1);
  writeFileSync(`${work}/${dir}/bantu.py`, "x = 2");
  const again = go();
  assert.equal((await allow(s, "once")).run!.changed, true);
  assert.match(await again, /LOLOS/);
  // Isinya berubah sesudah owner lihat kartunya.
  const swapped = go();
  const [p] = await s.pending();
  writeFileSync(`${work}/${dir}/a.py`, "print('ganti')");
  await s.flow.decide(p!.id, p!.hash, true, "", { run: "once" });
  assert.match(await swapped, /KENDALA ALAT[\s\S]*berubah waktu nunggu izin/);
  s.runner.setPolicy("python", "off");
  assert.match(await go(), /Dimatiin owner/);
  s.flow.stop(id);
});

test("script nggak bisa baca, nulis, atau internetan di luar batasnya", async () => {
  const luar = realpathSync(mkdtempSync(`${tmpdir()}/duo-luar-`));
  writeFileSync(`${luar}/rahasia.txt`, "rahasia");
  const dir = project({
    "a.py": `import os, socket, subprocess
def coba(nama, f):
    try: f(); print(nama, "TEMBUS")
    except Exception as e: print(nama, "ditolak")
coba("baca", lambda: open("${luar}/rahasia.txt").read())
coba("tulis", lambda: open("${luar}/baru.txt", "w"))
coba("timpa", lambda: open(__file__, "w"))
coba("jaringan", lambda: socket.create_connection(("1.1.1.1", 53), 2))
coba("shell", lambda: subprocess.run(["/bin/ls", "/"], check=True))
coba("rahasia", lambda: open("${work}/proyek${n + 1}/.env").read())
print("TOKEN" in str(os.environ), sorted(k for k in os.environ if k.startswith(("DUO_DATA", "ANTHROPIC", "OPENAI"))))
`,
    ".env": "K=1",
  });
  process.env.UJI_TOKEN = "x";
  let text = "";
  const s = setup({ plan: () => brief([runs()]), work: async (_j, ctx) => ((text = await ctx.operate!({ op: "python", script: `${dir}/a.py` })), {}) });
  const id = await s.begin();
  await allow(s);
  await s.until(id, "result_ready");
  assert.doesNotMatch(text, /TEMBUS/);
  assert.equal(text.match(/ditolak/g)?.length, 6, text);
  assert.match(text, /False \[\]/);
  // Folder yang belum diizinin tetap lewat broker.
  assert.equal(existsSync(`${luar}/baru.txt`), false);
});

test("tes yang gagal itu revisi kreatif, bukan kendala alat, dan ChatGPT bisa nandain kendala", async () => {
  const dir = project({ "a.py": "assert 1 == 2, 'beda'" });
  let round = 0;
  const s = setup({
    plan: () => brief([runs()]),
    work: async (_j, ctx) => (round++ ? {} : (void (await ctx.operate!({ op: "python", script: `${dir}/a.py` })), {})),
    review: () => (round === 1 ? verdict("revise", [["k1", "fail"]], [fix("kode")]) : verdict("revise", [["k1", "fail"]], [{ stage: "kode", kind: "technical", instruction: "Koneksinya putus" }])),
  });
  const id = await s.begin();
  await allow(s);
  const t = await s.until(id, "held");
  assert.equal(s.store.runs(id).at(-1)!.status, "failed");
  assert.deepEqual([t.round, t.techRound, t.block!.cause], [1, 1, "review"]);
});

test("jeda baru diakui sesudah prosesnya selesai, dan lanjut cuma ngerjain sisanya", async () => {
  let go!: () => void;
  const dir = project({ "catatan.txt": "v1" });
  const s = setup({
    plan: () => brief([stage("a", "claude", { tools: ["files"] }), stage("b", "claude", { tools: ["files"] })]),
    work: async (j, ctx) => {
      if (j.stage.id === "a") {
        assert.ok((await ctx.file("Write", { file_path: `${work}/${dir}/catatan.txt` }, true))?.ok);
        writeFileSync(`${work}/${dir}/catatan.txt`, "v2");
        await new Promise<void>((r) => (go = r));
      }
      return {};
    },
  });
  const id = await s.begin();
  await s.wait(() => !!go, "worker");
  s.flow.pause(id, true);
  assert.equal(stateLabel(s.store.task(id)!, s.flow.state()), "Nunggu langkah ini selesai, lalu dijeda");
  go();
  const t = await s.until(id, "stopped");
  assert.equal(stateLabel(t, s.flow.state()), "Dijeda");
  await s.wait(() => !!s.store.task(id)!.checkpoint, "checkpoint");
  // File diselametin tepat sebelum diubah worker.
  const b = s.store.backups(id).find((x) => x.auto)!;
  assert.equal((await s.backups.preview(b.id)).files[0]!.state, "changed");
  writeFileSync(`${work}/${dir}/catatan.txt`, "v3");
  s.flow.resume(id);
  const done = await s.until(id, "result_ready");
  const order = s.jobs.map((j) => j.stage.id);
  assert.equal(order.at(-1), "b");
  assert.ok(order.length <= 2);
  assert.match(s.jobs.at(-1)!.prompt, /catatan\.txt berubah/);
  assert.equal(done.briefVersion, 1);
});

test("backup asli: isi README doang ditolak, bisa dipulihin, dan yang rusak ketahuan", async () => {
  const dir = project({ "a/README.md": "x", "b/kode.luau": "return 1", "b/data.json": "{}" });
  const s = setup();
  const t = { id: "t1", briefVersion: 1 };
  await assert.rejects(s.backups.create(t, "a", [`${work}/${dir}/a`], "x"), /README/);
  const b = await s.backups.create(t, "a", [`${work}/${dir}/b`], "x");
  assert.equal(b.files.length, 2);
  writeFileSync(`${work}/${dir}/b/kode.luau`, "rusak");
  assert.deepEqual((await s.backups.preview(b.id)).files.map((f) => f.state).sort(), ["changed", "same"]);
  await s.backups.restore(b.id, "place");
  assert.equal(readFileSync(`${work}/${dir}/b/kode.luau`, "utf8"), "return 1");
  // Versi yang ketimpa juga diselametin.
  assert.ok(s.store.backups("t1").some((x) => x.label.startsWith("Sebelum pemulihan")));
});

test("CSV yang kurang, dobel, NaN, kebulatan, atau lewat batas ditolak", () => {
  const s = spec({ rows: 3, key: ["k"], numeric: ["v"], limits: [{ column: "v", min: null, max: 1 }], phase: { column: "f", decimals: 4 } });
  const ok = "k,f,v\na,0.12345,0.1\nb,0.2,0.2\nc,0.3,1\n";
  assert.deepEqual(csvProblems(ok, s), []);
  for (const [raw, want] of [
    ["k,f,v\na,0.12345,0.1\nb,0.2,0.2\n", /Kurang 1/], [ok.replace("\nc,", "\na,"), /dobel/], [ok.replace("0.2\n", "NaN\n"), /NaN/], [ok.replace(",1\n", ",\n"), /kosong/],
    [ok.replace("0.12345", "0.12"), /kebulatan/], [ok.replace(",1\n", ",1.01\n"), /di luar batas/], ["k,v\na,1\n", /Kolom nggak ada: f/], ["", /kosong/],
  ] as const) assert.match(csvProblems(raw, s).join(" "), want);
});

test("CSV yang nggak berasal dari eksekusi tercatat nggak dianggap bukti", async () => {
  const dir = project({ "palsu.csv": "k,v\na,1\n" });
  const s = setup({ plan: () => brief([runs()], [{ ...crit("k1"), verify: spec({ file: `${dir}/palsu.csv`, rows: 1, key: ["k"] }) }]), review: () => verdict("pass") });
  const t = await s.until(await s.begin(), "result_ready");
  assert.deepEqual([t.checks.k1!.status, t.proofs!.k1!.state], ["fail", "failed"]);
  assert.match(t.proofs!.k1!.note, /nggak cocok sama output/);
});

test("tes Python nggak bisa dipakai buat kriteria Luau", async () => {
  const dir = project({ "a.py": "print(1)" });
  const s = setup({ plan: () => brief([runs()], [{ ...crit("k1"), verify: spec({ type: "run", op: "luau" }) }]), work: async (_j, ctx) => (await ctx.operate!({ op: "python", script: `${dir}/a.py` }), {}), review: () => verdict("pass") });
  const id = await s.begin();
  await allow(s);
  const t = await s.until(id, "result_ready");
  assert.equal(t.checks.k1!.status, "untested");
  assert.match(t.proofs!.k1!.note, /nggak bisa gantiin/);
});

test("pemulihan jatah revisi cuma lewat owner dan kecatat", async () => {
  const s = setup({
    plan: () => brief([stage("kode", "claude", { tools: ["files"] })]),
    review: () => verdict("revise", [["k1", "fail"]], [fix("kode", "Bikin backup asli dan jalankan script yang belum dijalankan.")]),
  });
  const id = await s.begin();
  const t = await s.until(id, "result_ready");
  assert.equal(t.round, 2);
  const r = await s.flow.recovery(id);
  assert.equal(s.store.task(id)!.round, 2);
  assert.deepEqual([r.budget.restorable, r.noRun.length, r.reviews[0]!.cause], [2, 1, "technical"]);
  s.flow.recoverBudget(id, 2, ["kode"], "Alat tesnya belum ada");
  const now = s.store.task(id)!;
  assert.deepEqual([now.round, now.budget!.length, now.state, now.stages[0]!.tools], [0, 1, "result_ready", ["files", "run"]]);
  assert.throws(() => s.flow.recoverBudget(id, 1, [], "lagi"), /lebih banyak/);
});

test("restart nggak ngulang eksekusi, dan checkpoint tetap ada", async () => {
  const db = `${mkdtempSync(`${tmpdir()}/duo-db-`)}/duo.db`;
  const s = setup({}, new Store(db));
  const id = await s.begin();
  const t = await s.until(id, "result_ready");
  s.store.save({ ...t, state: "stopped", checkpoint: { at: 1, stage: "kode", files: [] } });
  s.store.saveRun({ ...({ id: "r1", op: "python", role: "claude", taskId: id, threadId: t.threadId, stage: "kode", attempt: 1, title: "x", args: [], startedAt: 1, outputs: [] } as unknown as RunRecord), status: "running" });
  const next = setup({}, new Store(db));
  next.runner.recover();
  assert.equal(next.store.runOf("r1")!.status, "stopped");
  assert.equal(next.store.task(id)!.checkpoint!.at, 1);
  assert.equal(next.jobs.length, 0);
});

test("cuma satu eksekusi, dan aksi sensitif tetap minta izin sendiri", async () => {
  const dir = project({ "a.py": "import time; time.sleep(0.4)" });
  const s = setup({ plan: () => brief([runs({ tools: ["files", "run", "studio_edit"] })]), work: async (_j, ctx) => {
    const all = await Promise.allSettled([ctx.operate!({ op: "python", script: `${dir}/a.py` }), ctx.operate!({ op: "python", script: `${dir}/a.py` })]);
    assert.deepEqual(all.map((a) => a.status).sort(), ["fulfilled", "rejected"]);
    void ctx.act(act({ target: async () => ({ key: "x", label: "x" }) }));
    await new Promise((r) => ctx.signal.addEventListener("abort", r));
    return {};
  } });
  s.runner.setPolicy("python", "project");
  const id = await s.begin();
  await allow(s, "project");
  await s.wait(() => s.store.openActions().some((a) => a.kind === "studio" && a.status === "pending"), "izin Studio");
  assert.equal(s.runner.grants().length, 1);
  s.flow.stop(id);
});
