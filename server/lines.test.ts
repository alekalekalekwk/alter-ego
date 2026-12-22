import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { readLines } from "./lines.ts";

test("baris yang kepotong disambung, termasuk huruf multibyte", () => {
  const s = new PassThrough();
  const got: string[] = [];
  readLines(s, 100, (l) => got.push(l), () => assert.fail());
  const bytes = Buffer.from('{"a":"é"}\n\n{"b":1}\nsisa');
  for (const b of bytes) s.write(Buffer.from([b]));
  return new Promise<void>((done) => setImmediate(() => {
    assert.deepEqual(got, ['{"a":"é"}', '{"b":1}']);
    done();
  }));
});

test("baris kegedean dilaporin sekali aja", async () => {
  const s = new PassThrough();
  let big = 0;
  readLines(s, 10, () => assert.fail(), () => big++);
  s.write("a".repeat(8));
  s.write("a".repeat(8));
  s.write("a".repeat(8));
  await new Promise((r) => setImmediate(r));
  assert.equal(big, 1);
});
