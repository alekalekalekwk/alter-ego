import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { imagePath, isImage, readImage, saveUpload } from "./images.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("gambar dikenali dari isinya", () => {
  const name = saveUpload(PNG)!;
  try {
    assert.ok(isImage(name));
    assert.deepEqual(readImage(name), { mime: "image/png", data: PNG.toString("base64") });
  } finally {
    rmSync(imagePath(name));
  }
  assert.equal(saveUpload(Buffer.from("<svg onload=alert(1)>")), null);
  assert.equal(saveUpload(Buffer.alloc(0)), null);
});

test("nama gambar nggak bisa nunjuk ke file lain", () => {
  for (const bad of ["../duo.db", "duo.db", "", "00000000-0000-0000-0000-000000000000.png"]) assert.equal(isImage(bad), false);
});
