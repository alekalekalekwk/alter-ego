import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "../fixtures/fake.ts";
import type { Task } from "../shared.ts";
import { type ActRequest, Ledger } from "./ledger.ts";
import { Store } from "./store.ts";

function setup() {
  const store = new Store(":memory:");
  const ledger = new Ledger(store, { changed() {}, log() {} });
  const abort = new AbortController();
  const task = { id: "t1", threadId: "o1", briefVersion: 1 } as Task;
  const ask = async (over: Partial<ActRequest> = {}) => {
    const answer = ledger.request({ task, stage: "s", role: "claude" }, act(over), abort.signal);
    for (let i = 0; i < 20 && !store.openActions().some((a) => a.status === "pending"); i++) await new Promise((r) => setTimeout(r, 1));
    return { answer, action: store.openActions().findLast((a) => a.status === "pending")! };
  };
  return { store, ledger, abort, ask };
}
const place = (key: string) => async () => ({ key, label: key });

test("klik dua kali cuma ngejalanin sekali", async () => {
  const { store, ledger, ask } = setup();
  const { answer, action } = await ask({ callId: "c1" });
  const clicks = await Promise.allSettled([1, 2, 3].map(() => ledger.decide(action.id, action.hash, true)));
  assert.equal(clicks.filter((c) => c.status === "fulfilled").length, 1);
  assert.equal((await answer).ok, true);
  assert.equal(store.actions()[0]!.status, "running");
  ledger.finish("c1", true, "beres");
  ledger.finish("c1", false, "telat");
  assert.equal(store.actions()[0]!.status, "done");
});

test("target berubah, isi berubah, dan biaya naik bikin izinnya hangus", async () => {
  let key = "Danau";
  let base = "v1";
  let credits = 10;
  const cases: [Partial<ActRequest>, () => void, RegExp][] = [
    [{ target: () => place(key)() }, () => (key = "Place lain"), /Target berubah/],
    [{ baseline: async () => base }, () => (base = "v2"), /udah beda/],
    [{ kind: "credit", cost: async () => ({ credits, label: "" }) }, () => (credits = 11), /Biaya naik dari 10 jadi 11/],
    [{ target: () => (key === "tutup" ? Promise.reject(new Error("Place-nya ketutup.")) : place(key)()) }, () => (key = "tutup"), /ketutup/],
  ];
  for (const [req, change, why] of cases) {
    const { store, ledger, ask } = setup();
    const { answer, action } = await ask(req);
    change();
    await assert.rejects(ledger.decide(action.id, action.hash, true), why);
    assert.equal((await answer).ok, false);
    assert.equal(store.actions()[0]!.status, "expired");
  }
});

test("biaya turun tetap boleh", async () => {
  let credits = 10;
  const { ledger, ask } = setup();
  const { answer, action } = await ask({ kind: "credit", cost: async () => ({ credits, label: "" }) });
  credits = 8;
  await ledger.decide(action.id, action.hash, true);
  assert.equal((await answer).ok, true);
});

test("info penting kurang: nggak bisa diizinin, tapi bisa ditolak", async () => {
  const { ledger, ask } = setup();
  const gone = () => Promise.reject(new Error("Biayanya nggak kebaca."));
  const { answer, action } = await ask({ kind: "credit", cost: gone });
  assert.equal(action.blocked, "Biayanya nggak kebaca.");
  await assert.rejects(ledger.decide(action.id, action.hash, true), /nggak kebaca/);
  assert.equal((await answer).ok, false);
});

test("isi yang beda sama yang dilihat owner ditolak", async () => {
  const { ledger, ask } = setup();
  const { action } = await ask();
  await assert.rejects(ledger.decide(action.id, "hash-lain", true), /beda sama yang ditampilin/);
});

test("upload dan generate yang sama nggak pernah diulang, edit yang sama ditandai", async () => {
  for (const kind of ["upload", "credit"] as const) {
    const { ledger, ask, store } = setup();
    const { action } = await ask({ kind, callId: "x" });
    await ledger.decide(action.id, action.hash, true);
    ledger.finish("x", true, "");
    const again = await ledger.request({ task: { id: "t1", threadId: "o1", briefVersion: 1 } as Task, stage: "s", role: "claude" }, act({ kind }), new AbortController().signal);
    assert.match(again.note!, /udah pernah/);
    assert.equal(store.actions().length, 1);
  }
  const { ledger, ask } = setup();
  const first = await ask({ callId: "y" });
  assert.equal(first.action.duplicate, false);
  await ledger.decide(first.action.id, first.action.hash, true);
  ledger.finish("y", true, "");
  assert.equal((await ask()).action.duplicate, true);
});

test("task dihentiin waktu izin nunggu atau lagi dicek ulang", async () => {
  const { store, ledger, abort, ask } = setup();
  let slow = false;
  const { answer, action } = await ask({ target: async () => (slow && (await new Promise((r) => setTimeout(r, 10))), { key: "a", label: "a" }) });
  slow = true;
  const click = ledger.decide(action.id, action.hash, true);
  abort.abort();
  assert.equal((await answer).ok, false);
  await assert.rejects(click, /keburu dihentiin/);
  assert.equal(store.actions()[0]!.status, "cancelled");
});
