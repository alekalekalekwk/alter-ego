import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { answer, brief, crit, setup, stage } from "../fixtures/fake.ts";
import type { Worker } from "./agents.ts";
import { codesIn, conditions, factsIn, parse, redact } from "./facts.ts";
import { History } from "./import.ts";
import { Library } from "./library.ts";
import { Recall } from "./recall.ts";
import { Store } from "./store.ts";
import { proposals, propose } from "./writeback.ts";

const NOTES: Record<string, string> = {
  "Home.md": "# Home\n\n[[Burung Hantu]]",
  "Monster/Burung Hantu.md": "---\naliases: [Owlet]\ntags: [monster]\n---\n# Burung Hantu\n\nKonsep: pengintai di atap yang niru suara anak.\n\n## Rig\n\nRig 32 bone, LOD0 6.000 tris.",
  "Monster/Belut.md": "# Belut\n\nMonster sungai yang nyamar jadi akar. Rig 20 bone.",
  "Log/2026-12-01.md": "## AB 01 — Danau v120\nBurung Hantu masuk Edit. Save Danau v120. Belum Publish. Rollback di ServerStorage.\n\n## AB 02 — Danau v131\nBelut pindah ke sungai timur dan kolam tengah. Status HOLD, tes offline doang. Pending: suara belut waktu muncul dari air.",
  "Todo.md": "# Todo\n\n- [ ] Rekam suara Burung Hantu\n- [x] Rig Belut\n- Owner minta atap dibikin lebih tinggi dari rumah lain.",
  "Todo.bak_20261201.md": "# Todo\n\n- [ ] Burung Hantu versi cadangan",
  "Rahasia.md": "# Akses\n\nBurung Hantu upload pakai api_key: abcdef1234567890SECRET dan sk-ant-abcdefghijklmnop1234",
};

function world(notes = NOTES) {
  const dir = mkdtempSync(`${tmpdir()}/duo-memory-`);
  const vault = `${dir}/vault`;
  for (const [path, text] of Object.entries(notes)) {
    mkdirSync(`${vault}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
    writeFileSync(`${vault}/${path}`, text);
  }
  mkdirSync(`${dir}/out/Belut_01`, { recursive: true });
  mkdirSync(`${dir}/out/Belut_02`, { recursive: true });
  writeFileSync(`${dir}/out/Belut_01/Status.md`, "Belut kandidat pertama, 14 bone.");
  writeFileSync(`${dir}/out/Belut_02/Status.md`, "Belut kandidat kedua, 20 bone.");
  writeFileSync(`${dir}/out/Belut_02/belut.blend`, "x".repeat(2_000));
  writeFileSync(`${dir}/memory.json`, JSON.stringify({
    sources: [{ id: "vault", kind: "vault", label: "Vault", path: vault }, { id: "out", kind: "folder", label: "Produksi", path: `${dir}/out` }],
    folders: { Monster: "monsters" }, topics: [{ name: "Paket AB", category: "map", aliases: ["AB"] }], logs: ["Log", "Todo.md"], places: ["Danau"],
    overview: [{ path: "Home.md", roles: ["horror"] }], skipText: ["RAHASIA TES"],
  }));
  const open = (store: Store, db = ":memory:") => new Library(store, () => {}, db, `${dir}/memory.json`);
  return { dir, vault, open };
}

test("kode batch disamain bentuknya, dan kondisi dibedain", () => {
  assert.deepEqual(codesIn("AB 01, AB-01, AB02 dan LOD0"), ["AB01", "AB02"]);
  assert.deepEqual(conditions("Save Danau v120. Belum Publish. Status HOLD."), ["cloud save v120", "belum Publish", "HOLD"]);
  const p = parse("---\naliases: [X, Y]\n---\n# Judul\n\n## A\nisi\n### B\n[[Lain|x]]\n```\n# bukan judul\n```", "f", 0);
  assert.deepEqual([p.title, p.aliases, p.links, p.chunks.map((c) => c.heading)], ["Judul", ["X", "Y"], ["Lain"], ["A", "A › B"]]);
});

test("keputusan cuma diambil dari kalimat yang beneran memutuskan", () => {
  const list = (text: string) => factsIn({ heading: "", text, date: 0 }, false, []).filter((f) => f.kind === "decision").length;
  assert.equal(list("Owner minta atap dibikin lebih tinggi dari rumah lain."), 1);
  for (const t of ["Ganti rig karakter ke R15 dulu (belum diputusin).", "HOLD untuk keputusan owner, detail di laporan.", "| Tembok | siap | Keputusan owner dan tim |"]) assert.equal(list(t), 0, t);
});

test("kunci dan password disensor sebelum masuk index", async () => {
  assert.ok(!/abcdef123|hunter2xx/.test(redact("password: hunter2xxx dan token sk-abcdef1234567890abcd")));
  const w = world();
  const lib = w.open(new Store(":memory:"));
  await lib.refresh();
  const all = lib.db.prepare("SELECT text FROM chunks").all().map((r) => r.text).join("\n");
  assert.ok(all.includes("[disensor]") && !all.includes("SECRET") && !all.includes("sk-ant"));
});

test("cuma file yang berubah yang dibaca ulang, cadangan dan symlink dilewat, dan Vault nggak disentuh", async () => {
  const w = world();
  symlinkSync("/etc/hosts", `${w.vault}/Bocor.md`);
  const before = readFileSync(`${w.vault}/Todo.md`, "utf8");
  const lib = w.open(new Store(":memory:"));
  await lib.refresh();
  const docs = () => lib.db.prepare("SELECT id, path, hash FROM docs WHERE source = 'vault' ORDER BY path").all() as { id: number; path: string; hash: string }[];
  const chunk = () => Number(lib.db.prepare("SELECT MAX(id) AS n FROM chunks").get()!.n);
  assert.deepEqual(docs().map((d) => d.path), Object.keys(NOTES).filter((p) => !p.includes(".bak")).sort());
  const top = chunk();
  await lib.refresh();
  assert.equal(chunk(), top);
  appendFileSync(`${w.vault}/Monster/Belut.md`, "\n\n## Baru\nBisa manjat.");
  rmSync(`${w.vault}/Rahasia.md`);
  await lib.refresh();
  assert.ok(chunk() > top);
  assert.ok(!docs().some((d) => d.path === "Rahasia.md"));
  assert.ok(lib.match('"manjat"').length === 1);
  assert.equal(readFileSync(`${w.vault}/Todo.md`, "utf8"), before);
  assert.deepEqual(lib.baseline().map((b) => [b.place, b.version]), [["Danau", 131]]);
  assert.ok(lib.status().verified);
});

test("status nyambung nggak dikasih kalau foldernya nggak ada", async () => {
  const w = world();
  rmSync(w.vault, { recursive: true });
  const lib = w.open(new Store(":memory:"));
  await lib.refresh();
  const s = lib.status();
  assert.deepEqual([s.sources[0]!.state, s.verified], ["missing", null]);
});

test("konteks dipilih per topik: alias kebaca, topik lain nggak ikut, versi terbaru di atas", async () => {
  const w = world();
  const store = new Store(":memory:");
  const lib = w.open(store);
  await lib.refresh();
  const recall = new Recall(store, lib);
  const owl = (await recall.recall({ role: "astra", threadId: "a", query: "Apa status Owlet?" }))!;
  assert.deepEqual(owl.topics, ["Burung Hantu"]);
  assert.match(owl.text, /32 bone/);
  assert.doesNotMatch(owl.text, /nyamar jadi akar/);
  assert.doesNotMatch(owl.text, /versi cadangan/);
  const eel = (await recall.recall({ role: "astra", threadId: "b", query: "lanjut", hint: "Belut" }))!;
  const order = eel.items.map((i) => i.title);
  assert.ok(order.includes("Belut_02/Status.md"));
  assert.ok(!order.includes("Belut_01/Status.md") || order.indexOf("Belut_02/Status.md") < order.indexOf("Belut_01/Status.md"));
  // AB 01 dan AB 02 satu alias, tapi yang ditanya cuma salah satunya.
  const ab = (await recall.recall({ role: "claude", threadId: "c", query: "progres AB 02" }))!;
  assert.match(ab.items[0]!.heading, /AB 02/);
  const none = (await recall.recall({ role: "claude", threadId: "d", query: "progres ZZ 99" }))!;
  assert.match(none.text, /Nggak ketemu catatan apa pun soal: ZZ99/);
  assert.equal(await recall.recall({ role: "claude", threadId: "e", query: "halo" }), null);
});

test("yang dikecualiin hilang, yang disematin ikut, dan isi yang sama nggak dikirim dua kali di sesi yang sama", async () => {
  const w = world();
  const store = new Store(":memory:");
  const lib = w.open(store);
  await lib.refresh();
  const recall = new Recall(store, lib);
  const ask = (session: string | null) => recall.recall({ role: "astra", threadId: "a", query: "Burung Hantu", session });
  recall.setExcluded("vault:Monster/Burung Hantu.md", true);
  recall.setPinned("a", "vault:Monster/Belut.md", true);
  const first = (await ask(null))!;
  assert.ok(!first.items.some((i) => i.title.startsWith("Monster/Burung")) && first.items.some((i) => i.why === "disematin owner"));
  recall.bind("a", "astra", "s1");
  const second = (await ask("s1"))!;
  assert.equal(second.items.length, 0);
  assert.match(second.text, /Udah dikasih sebelumnya/);
  assert.ok((await ask("s2"))!.items.length > 0);
});

test("konflik cuma muncul sekali, dan keputusan owner ikut kebawa", async () => {
  const w = world();
  const store = new Store(":memory:");
  const lib = w.open(store);
  await lib.refresh();
  const recall = new Recall(store, lib);
  const [a, b] = ["Monster/Belut.md", "Belut_02/Status.md"].map((p) => Number(lib.db.prepare("SELECT id FROM docs WHERE path = ?").get(p)!.id));
  const c = { about: "Jumlah bone", a: { doc: a!, says: "20" }, b: { doc: b!, says: "22" }, by: "ChatGPT" };
  recall.report([c, c]);
  recall.report([c]);
  assert.equal(recall.conflicts().length, 1);
  assert.match((await recall.recall({ role: "astra", threadId: "a", query: "Belut" }))!.text, /belum diputusin owner/);
  recall.resolve(recall.conflicts()[0]!.id, "Pakai 20 bone");
  recall.report([c]);
  assert.equal(recall.conflicts().filter((x) => x.status === "open").length, 0);
  assert.match((await recall.recall({ role: "astra", threadId: "b", query: "Belut" }))!.text, /Pakai 20 bone/);
});

test("semua jalur dapat memory: obrolan, konsultasi, brief, serah terima, dan review", async () => {
  const w = world();
  let asked = false;
  const s = setup({
    memory: (store) => new Recall(store, lib = w.open(store)),
    chat: () => (asked ? answer("oke") : ((asked = true), answer("", { consult: { role: "horror", question: "Konsep Burung Hantu apa?" } }))),
    plan: () => brief([stage("rig", "astra", { title: "Rig Burung Hantu" })], [crit("k1")], { title: "Rig Burung Hantu" }),
  });
  var lib!: Library;
  await lib.refresh();
  await s.chat.send(null, "auto", "Lanjut Burung Hantu", []).done;
  assert.match(s.chats[0]!.context, /niru suara anak/);
  assert.match(s.consults[0]!.prompt, /niru suara anak/);
  const id = await s.begin("Benerin rig Burung Hantu");
  await s.until(id, "result_ready");
  assert.match(s.plans[0]!.context, /32 bone/);
  assert.match(s.jobs[0]!.prompt, /Dari catatan proyek[\s\S]*32 bone/);
  assert.match(s.reviews[0]!, /32 bone/);
  s.flow.accept(id, "full");
  propose(s.store, lib, s.store.task(id)!);
  const p = proposals(s.store);
  assert.ok(p[0]!.path.startsWith("Log/") && p[0]!.add.some((l) => l.includes("Rig Burung Hantu")));
  assert.equal(readFileSync(`${w.vault}/Todo.md`, "utf8"), NOTES["Todo.md"]);
});

test("keputusan pengganti baru ngelepas yang lama waktu dikunci owner", () => {
  const { flow, store } = setup();
  const th = store.newThread("x", null).id;
  const old = flow.lock(th, { text: "atap merah", source: "o", project: true });
  const next = flow.lock(th, { text: "atap hitam", source: "o", project: true, status: "proposed", replaces: old.id, reason: "terlalu cerah" });
  assert.equal(store.decision(old.id)!.status, "locked");
  flow.settle(next.id, "locked");
  assert.deepEqual([store.decision(old.id)!.status, store.decision(old.id)!.replacedBy], ["released", next.id]);
});

test("impor: harus lewat pratinjau, obrolan lain dan isi yang sama dilewat", async () => {
  const w = world();
  const lib = w.open(new Store(":memory:"));
  await lib.refresh();
  const line = (lane: string, text: string) => ({ lane, text, at: 1_790_000_000_000 });
  const worker = {
    oldChats: async () => [{ id: "1", title: "Burung Hantu", folder: "/x", at: 5 }, { id: "2", title: "Resep", folder: "/x", at: 5 }],
    transcript: async () => ({
      title: "Burung Hantu", at: 5, partial: false,
      lines: [
        line("lu", "Owner minta Burung Hantu dikasih mata kuning yang nyala waktu malam di atap."), line("codex", "Resep rendang yang enak itu santannya harus kental dan apinya kecil terus."),
        line("codex", "Monster sungai yang nyamar jadi akar. Rig 20 bone. Ini soal Belut."), line("lu", "RAHASIA TES: Burung Hantu jawabannya empat puluh dua, jangan sampai masuk."),
      ],
    }),
  } as unknown as Worker;
  const h = new History({ codex: worker, claude: { ...worker, oldChats: async () => [] } as Worker }, lib);
  const { chats } = await h.list(0, 10);
  assert.deepEqual(chats.map((c) => c.likely), [true, false]);
  assert.equal(h.add("codex", "1"), null);
  const p = await h.preview("codex", "1");
  assert.deepEqual([p.relevant, p.skipped, p.counts.decision], [2, 2, 1]);
  assert.equal(h.add("codex", "1")!.added, 2);
  assert.equal((await h.preview("codex", "1")).relevant, 2);
  const store = new Store(":memory:");
  const pack = (await new Recall(store, lib).recall({ role: "horror", threadId: "a", query: "Burung Hantu" }))!;
  assert.ok(pack.items.some((i) => i.kind === "import") && /klaim/.test(pack.text));
  assert.ok(!lib.match('"rendang"').length && !lib.match('"empat"').length);
});
