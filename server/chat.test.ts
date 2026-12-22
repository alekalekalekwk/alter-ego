import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAT } from "../shared.ts";
import type { ChatAnswer, ChatInput, Chatter } from "./agents.ts";
import { Chat } from "./chat.ts";
import { Store } from "./store.ts";

const answer = (text: string, more: Partial<ChatAnswer> = {}): ChatAnswer => ({ text, proposal: null, artDirection: null, ...more });

function setup(over: Partial<Record<"chatgpt" | "claude", Chatter["chat"]>> = {}) {
  const store = new Store(":memory:");
  const inputs: Record<string, ChatInput[]> = { chatgpt: [], claude: [] };
  const lane = (name: "chatgpt" | "claude"): Chatter => ({
    chat: async (input, ctx) => {
      inputs[name]!.push(input);
      ctx.remember(`sesi-${name}`);
      return over[name] ? over[name](input, ctx) : answer(`jawaban ${name}`);
    },
  });
  const chat = new Chat(store, { chatgpt: lane("chatgpt"), claude: lane("claude") }, { changed() {}, event() {} });
  return { chat, store, inputs, texts: () => store.events(CHAT).map((e) => `${e.lane}:${e.kind}:${e.text}`) };
}

test("AI satunya dikasih obrolan yang belum dia lihat, sekali aja", async () => {
  const { chat, inputs } = setup();
  await chat.send("chatgpt", "gaya rumahnya gimana?", []);
  await chat.send("claude", "bisa dikerjain?", []);
  await chat.send("claude", "berapa lama?", []);
  await chat.send("chatgpt", "oke", []);

  assert.equal(inputs.chatgpt![0]!.context, "");
  assert.match(inputs.claude![0]!.context, /Pemilik game: gaya rumahnya gimana\?\n\nChatGPT: jawaban chatgpt/);
  assert.doesNotMatch(inputs.claude![0]!.context, /bisa dikerjain/);
  assert.equal(inputs.claude![1]!.context, "");
  assert.equal(inputs.claude![1]!.session, "sesi-claude");
  assert.match(inputs.chatgpt![1]!.context, /Claude: jawaban claude/);
  assert.doesNotMatch(inputs.chatgpt![1]!.context, /gaya rumahnya/);
});

test("jawaban gagal nggak ngilangin konteks, dan obrolan bisa lanjut", async () => {
  let fail = true;
  const { chat, inputs, texts } = setup({
    claude: async () => {
      if (fail) throw new Error("limit habis");
      return answer("siap");
    },
  });
  await chat.send("chatgpt", "halo", []);
  await chat.send("claude", "cek", []);
  assert.match(texts().at(-1)!, /app:error:Claude gagal ngejawab: limit habis/);
  assert.equal(chat.state().busy, null);
  fail = false;
  await chat.send("claude", "lagi", []);
  assert.match(inputs.claude![1]!.context, /jawaban chatgpt/);
});

test("satu jawaban di satu waktu, dan bisa dihentiin", async () => {
  const { chat, texts } = setup({
    chatgpt: (_, ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("abort")))),
  });
  const turn = chat.send("chatgpt", "halo", []);
  assert.equal(chat.state().busy, "chatgpt");
  assert.throws(() => chat.send("claude", "hai", []), /masih ngejawab/);
  chat.stop();
  await turn;
  assert.equal(texts().at(-1), "app:message:Jawaban dihentiin.");
  assert.throws(() => chat.stop(), /nggak ada/);
});

test("usulan task dan arah visual masuk obrolan tanpa dijalanin", async () => {
  const proposal = { request: "Bikin lampu", useStudio: false, useBlender: true, useAudio: false };
  const { chat, store, texts } = setup({ chatgpt: async () => answer("nih", { proposal, artDirection: "# Gaya" }) });
  await chat.send("chatgpt", "bikinin lampu", []);
  assert.deepEqual(texts().slice(1), ["chatgpt:message:nih", `chatgpt:proposal:${JSON.stringify(proposal)}`, "chatgpt:art_direction:# Gaya"]);
  assert.equal(store.tasks().length, 0);
});

test("obrolan baru ngelupain sesi dan isi lama", async () => {
  const { chat, inputs } = setup();
  await chat.send("chatgpt", "rahasia lama", []);
  chat.reset();
  await chat.send("claude", "halo", []);
  await chat.send("chatgpt", "halo", []);
  assert.doesNotMatch(inputs.claude![0]!.context, /rahasia/);
  assert.equal(inputs.chatgpt![1]!.session, null);
});

test("pesan yang belum kejawab waktu app mati dikasih tahu, dan pesan kosong ditolak", () => {
  const { chat, store, texts } = setup();
  store.addEvent({ taskId: CHAT, lane: "lu", kind: "message", text: "halo" });
  chat.recover();
  chat.recover();
  assert.equal(texts().length, 2);
  assert.throws(() => chat.send("claude", "  ", []), /kosong/);
});
