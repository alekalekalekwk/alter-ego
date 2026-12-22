import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { collectAudio } from "./audio.ts";
import { BLENDER, ELEVEN, STUDIO, WORKSPACE } from "./config.ts";
import { slug } from "./director.ts";
import { judge } from "./policy.ts";

test("ChatGPT cuma bisa baca Studio", () => {
  assert.equal(judge(STUDIO, "script_read", {}), "allow");
  assert.equal(judge(STUDIO, "execute_luau", {}), "deny");
  assert.equal(judge("server_lain", "apa_aja", {}), "deny");
});

test("Blender cuma lewat file di folder project, dan selalu minta izin", () => {
  const run = (blend_file: unknown) => judge(BLENDER, "execute_blender_code_for_cli", { blend_file });
  assert.equal(run(`${WORKSPACE}/scene.blend`), "ask");
  assert.equal(run(`${WORKSPACE}/../scene.blend`), "deny");
  assert.equal(run("/Users/orang/kerjaan.blend"), "deny");
  assert.equal(run("scene.blend"), "deny");
  assert.equal(run(undefined), "deny");
  assert.equal(judge(BLENDER, "execute_blender_code", { code: "" }), "deny");
});

test("symlink nggak bisa dipakai buat keluar dari folder project", () => {
  const outside = mkdtempSync(`${tmpdir()}/duo-`);
  const link = `${WORKSPACE}/.tes-symlink-${process.pid}`;
  symlinkSync(outside, link);
  try {
    assert.equal(judge(BLENDER, "execute_blender_code_for_cli", { blend_file: `${link}/a.blend` }), "deny");
  } finally {
    unlinkSync(link);
    rmdirSync(outside);
  }
});

test("ElevenLabs: cek harga gratis, generate minta izin, selain audio ditolak", () => {
  const gen = (input: Record<string, unknown>) => judge(ELEVEN, "creative_generate_in_flow", input);
  assert.equal(gen({ node_type: "sfx", estimate_only: true }), "allow");
  assert.equal(gen({ node_type: "sfx" }), "ask");
  assert.equal(gen({ node_type: "sfx", estimate_only: "true" }), "ask");
  assert.equal(gen({ node_type: "video-generation" }), "deny");
  assert.equal(judge(ELEVEN, "creative_generate_speech", {}), "ask");
  assert.equal(judge(ELEVEN, "creative_generate_video", {}), "deny");
});

test("link audio cuma diambil dari hasil tool dan host ElevenLabs", () => {
  const links = new Map<string, string[]>();
  const good = "https://elevenlabsusercontent.com/a.mp3";
  const payload = {
    media: [
      { generation_id: "ok", kind: "audio", master_url: good, url: "http://elevenlabsusercontent.com/b.mp3" },
      { generation_id: "jahat", kind: "audio", master_url: "https://elevenlabsusercontent.com.evil.test/a.mp3" },
      { generation_id: "gambar", kind: "image", master_url: good },
    ],
  };
  collectAudio({ content: [{ type: "text", text: "bukan json" }, { type: "text", text: JSON.stringify(payload) }] }, links);
  assert.deepEqual([...links], [["ok", [good]]]);
});

test("nama file audio dibersihin", () => {
  assert.equal(slug("Pintu Buka.mp3"), "pintu-buka");
  assert.equal(slug("../../etc/passwd"), "etc-passwd");
  assert.equal(slug("..."), "audio");
});
