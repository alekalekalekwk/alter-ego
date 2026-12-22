import assert from "node:assert/strict";
import { test } from "node:test";
import type { Brief, Review, State } from "../shared.ts";
import { agreedBrief, type Builder, type Director } from "./agents.ts";
import { Flow } from "./flow.ts";
import { Store } from "./store.ts";

const BRIEF: Brief = { title: "Toko", summary: "s", visual_direction: "v", technical_notes: "t", deliverables: [], acceptance: [], assets: [], needs_claude: true };
const OK: Review = { verdict: "approve", summary: "oke", issues: [], asset_issues: [] };
const NO: Review = { verdict: "revise", summary: "kurang", issues: ["lampu"], asset_issues: [] };

const NONE = { useStudio: false, useBlender: false, useAudio: false };
const BLENDER = { ...NONE, useBlender: true };
const CRAFT = { report: "aset", files: ["assets/kursi.glb"] };

function setup(reviews: Review[], over: Partial<Director & Builder> = {}) {
  const store = new Store(":memory:");
  const notes: (string | null)[] = [];
  const director: Director = { brief: async () => BRIEF, craft: async () => CRAFT, review: async () => reviews.shift() ?? OK, ...over };
  const builder: Builder = { build: async (t) => (notes.push(t.note), "laporan"), ...over };
  const flow = new Flow(store, { director, builder }, { changed() {}, event() {} });
  const until = async (id: string, state: State) => {
    for (let i = 0; i < 200; i++) {
      if (store.task(id)!.state === state && !flow.snapshot().activeTaskId) return store.task(id)!;
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.fail(`mentok di ${store.task(id)!.state}, harusnya ${state}`);
  };
  return { store, flow, notes, until };
}

const hang = (_: unknown, ctx: { signal: AbortSignal }) =>
  new Promise<never>((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("abort"))));

test("jalan dari brief sampai selesai, dan nunggu user di dua titik", async () => {
  const { flow, until, notes } = setup([OK]);
  const { id } = flow.create("Bikin toko", NONE);
  await until(id, "brief_ready");
  assert.equal(notes.length, 0);
  flow.approve(id);
  await until(id, "result_ready");
  flow.approve(id);
  await until(id, "done");
});

test("revisi otomatis berhenti setelah 2 putaran dan bawa catatan review", async () => {
  const { flow, until, notes } = setup([NO, NO, NO, NO]);
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  flow.approve(id);
  const t = await until(id, "result_ready");
  assert.equal(notes.length, 3);
  assert.equal(notes[0], null);
  assert.match(notes[1]!, /lampu/);
  assert.equal(t.review!.verdict, "revise");
});

test("stop ngebatalin giliran, resume ngelanjutin dari tahap yang sama", async () => {
  let first = true;
  const { flow, until } = setup([OK], {
    build: async (t, ctx) => (first ? ((first = false), hang(t, ctx)) : "laporan"),
  });
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  flow.approve(id);
  await new Promise((r) => setTimeout(r, 5));
  flow.stop(id);
  assert.equal((await until(id, "stopped")).resumeState, "building");
  flow.resume(id);
  await until(id, "result_ready");
});

test("cuma satu giliran AI yang jalan di satu waktu", async () => {
  let running = 0;
  let peak = 0;
  const { flow, until } = setup([], {
    brief: async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return BRIEF;
    },
  });
  const ids = ["a", "b", "c"].map((r) => flow.create(r, NONE).id);
  for (const id of ids) await until(id, "brief_ready");
  assert.equal(peak, 1);
});

test("error bikin task gagal dan bisa diulang", async () => {
  let n = 0;
  const { flow, until } = setup([], {
    brief: async () => {
      if (!n++) throw new Error("limit habis");
      return BRIEF;
    },
  });
  const { id } = flow.create("x", NONE);
  assert.equal((await until(id, "failed")).error, "limit habis");
  flow.resume(id);
  await until(id, "brief_ready");
});

test("izin: sekali, selama task, dan batal kalau dihentiin", async () => {
  const { flow, store, until } = setup([]);
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  const t = store.task(id)!;
  const signal = new AbortController().signal;
  const reply = (d: "once" | "task" | "deny") => flow.answer(flow.snapshot().approvals[0]!.id, d);

  const a = flow.ask(t, "claude", { tool: "execute_luau", input: {} }, signal);
  reply("deny");
  assert.equal((await a).ok, false);
  const b = flow.ask(t, "claude", { tool: "execute_luau", input: {} }, signal);
  reply("once");
  assert.equal((await b).ok, true);
  const c = flow.ask(t, "claude", { tool: "execute_luau", input: {} }, signal);
  reply("task");
  assert.equal((await c).ok, true);
  assert.equal((await flow.ask(t, "claude", { tool: "execute_luau", input: {} }, signal)).ok, true);

  const abort = new AbortController();
  const d = flow.ask(t, "claude", { tool: "multi_edit", input: {} }, abort.signal);
  abort.abort();
  assert.equal((await d).ok, false);
  assert.equal(flow.snapshot().approvals.length, 0);
});

test("aksi di tahap yang salah ditolak", async () => {
  const { flow, until } = setup([]);
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  flow.approve(id);
  assert.throws(() => flow.approve(id), /pindah tahap/);
  assert.throws(() => flow.create("  ", NONE), /kosong/);
});

test("catatan revisi user ikut kebawa ke review berikutnya", async () => {
  const seen: string[] = [];
  const { flow, until } = setup([], { review: async (t) => (seen.push(agreedBrief(t)), OK) });
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  flow.approve(id);
  await until(id, "result_ready");
  flow.revise(id, "pintunya jadi merah");
  await until(id, "result_ready");
  assert.doesNotMatch(seen[0]!, /merah/);
  assert.match(seen[1]!, /merah/);
});

function trace(reviews: Review[], brief: Partial<Brief>) {
  const steps: string[] = [];
  const s = setup([], {
    brief: async () => ({ ...BRIEF, ...brief }),
    craft: async (t) => (steps.push(`aset:${t.assetNote ?? "baru"}`), CRAFT),
    build: async (t) => (steps.push(`claude:${t.note ?? (t.report ? "aset baru" : "baru")}`), "laporan"),
    review: async () => (steps.push("review"), reviews.shift() ?? OK),
  });
  return { ...s, steps };
}

test("ChatGPT bikin aset dulu, baru Claude", async () => {
  const { flow, until, steps } = trace([], { assets: ["kursi"] });
  const { id } = flow.create("x", BLENDER);
  await until(id, "brief_ready");
  flow.approve(id);
  assert.deepEqual((await until(id, "result_ready")).craft, CRAFT);
  assert.deepEqual(steps, ["aset:baru", "claude:baru", "review"]);
});

test("task yang cuma aset nggak lewat Claude", async () => {
  const { flow, until, steps } = trace([], { assets: ["kursi"], needs_claude: false });
  const { id } = flow.create("x", BLENDER);
  await until(id, "brief_ready");
  flow.approve(id);
  await until(id, "result_ready");
  assert.deepEqual(steps, ["aset:baru", "review"]);
});

test("aset di brief diabaikan kalau tool-nya nggak dinyalain", async () => {
  const { flow, until, steps } = trace([], { assets: ["kursi"], needs_claude: false });
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  flow.approve(id);
  await until(id, "result_ready");
  assert.deepEqual(steps, ["claude:baru", "review"]);
});

test("masalah aset balik ke ChatGPT, masalah kode ke Claude", async () => {
  const revise = (issues: string[], asset_issues: string[]): Review => ({ verdict: "revise", summary: "s", issues, asset_issues });
  const { flow, until, steps } = trace([revise([], ["kaki kursi"]), revise(["bug"], [])], { assets: ["kursi"] });
  const { id } = flow.create("x", BLENDER);
  await until(id, "brief_ready");
  flow.approve(id);
  await until(id, "result_ready");
  assert.deepEqual(steps, [
    "aset:baru", "claude:baru", "review",
    "aset:s\n- kaki kursi", "claude:aset baru", "review",
    "claude:s\n- bug", "review",
  ]);
});

test("user bisa milih siapa yang ngerevisi hasil", async () => {
  const { flow, until, steps } = trace([], { assets: ["kursi"] });
  const { id } = flow.create("x", BLENDER);
  await until(id, "brief_ready");
  flow.approve(id);
  await until(id, "result_ready");
  steps.length = 0;
  flow.revise(id, "lebih gemuk", "chatgpt");
  await until(id, "result_ready");
  assert.deepEqual(steps, ["aset:lebih gemuk", "claude:aset baru", "review"]);
});

test("yang kena biaya nggak bisa diizinin sekaligus, dan izin Claude nggak berlaku buat ChatGPT", async () => {
  const { flow, store, until } = setup([]);
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  const t = store.task(id)!;
  const signal = new AbortController().signal;
  const first = () => flow.snapshot().approvals[0]!.id;

  const paid = flow.ask(t, "chatgpt", { tool: "gen", input: {}, onceOnly: true }, signal);
  assert.throws(() => flow.answer(first(), "task"), /satu-satu/);
  flow.answer(first(), "once");
  assert.equal((await paid).ok, true);

  const claude = flow.ask(t, "claude", { tool: "x", input: {} }, signal);
  flow.answer(first(), "task");
  await claude;
  const other = flow.ask(t, "chatgpt", { tool: "x", input: {} }, signal);
  assert.equal(flow.snapshot().approvals.length, 1);
  flow.answer(first(), "deny");
  assert.equal((await other).ok, false);
});

test("arahan waktu nolak sampai ke AI dan kecatat", async () => {
  const { flow, store, until } = setup([]);
  const { id } = flow.create("x", NONE);
  await until(id, "brief_ready");
  const asked = flow.ask(store.task(id)!, "claude", { tool: "x", input: {} }, new AbortController().signal);
  flow.answer(flow.snapshot().approvals[0]!.id, "deny", "  pakai tool baca  ");
  assert.deepEqual(await asked, { ok: false, note: "pakai tool baca" });
  assert.equal(store.events(id).at(-1)!.text, "pakai tool baca");
  assert.match(agreedBrief(store.task(id)!), /pakai tool baca/);
});
