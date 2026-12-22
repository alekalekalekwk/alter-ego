import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { takeLock } from "./lock.ts";

test("server kedua ditolak, sisa kunci dari proses mati diambil alih", () => {
  const dir = mkdtempSync(`${tmpdir()}/duo-lock-`);
  const path = `${dir}/kunci`;
  try {
    const release = takeLock(path);
    assert.throws(() => takeLock(path), /udah jalan/);
    release();
    assert.equal(existsSync(path), false);
    writeFileSync(path, "99999999");
    takeLock(path)();
    writeFileSync(path, "rusak");
    takeLock(path)();
  } finally {
    rmSync(dir, { recursive: true });
  }
});
