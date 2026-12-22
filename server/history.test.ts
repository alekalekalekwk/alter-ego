import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatLine } from "../shared.ts";
import { cleanText, lastAnswers, lastTurns, SHOWN_TURNS, titleOf } from "./history.ts";

test("catatan sistem dibuang, isi tempelan user tetap ada", () => {
  assert.equal(cleanText("halo<system-reminder>rahasia\nsistem</system-reminder>"), "halo");
  assert.equal(cleanText('<pasted_content id="ab">isi</pasted_content id="ab">'), "isi");
  assert.equal(cleanText("<command-name>/x</command-name>"), "");
  assert.equal(cleanText("# Files mentioned by the user:\n\n## a.png: /x/a.png\n\n## My request:\ngas bro"), "gas bro");
  assert.equal(cleanText("![Hasil](/Users/x/a.png) ![b](https://x.id/b.png)"), "![Hasil](/Users/x/a.png) ![b](https://x.id/b.png)");
  assert.equal(cleanText("a".repeat(5000)).length, 4001);
});

test("judul diambil dari baris yang bermakna", () => {
  assert.equal(titleOf("Art Director", "x"), "Art Director");
  assert.equal(titleOf(null, '# Files pasted by the user:\n\n## "THE GAME"'), 'THE GAME"');
  assert.equal(titleOf(null, ""), "Tanpa judul");
});

test("cuma jawaban terakhir per giliran, dan giliran terakhir aja", () => {
  const lines: ChatLine[] = Array.from({ length: 20 }, (_, i) => [
    { lane: "lu" as const, text: `t${i}` }, { lane: "claude" as const, text: "bentar" }, { lane: "claude" as const, text: `j${i}` },
  ]).flat();
  const out = lastTurns(lastAnswers(lines));
  assert.equal(out.length, SHOWN_TURNS * 2);
  assert.deepEqual(out.slice(0, 2).map((l) => l.text), ["t5", "j5"]);
});
