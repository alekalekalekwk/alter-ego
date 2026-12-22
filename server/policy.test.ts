import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { collectAudio } from "./audio.ts";
import { BLENDER, ELEVEN, STUDIO, WORKSPACE } from "./config.ts";
import { slug } from "./director.ts";
import { classify, judge } from "./policy.ts";

test("ChatGPT cuma bisa baca Studio", () => {
  const can = ["studio_read"] as const;
  assert.equal(judge([...can], STUDIO, "script_read", {}), "allow");
  assert.equal(judge([...can], STUDIO, "execute_luau", {}), "deny");
  assert.equal(judge([], STUDIO, "script_read", {}), "deny");
  assert.equal(judge([...can], BLENDER, "execute_blender_code_for_cli", { blend_file: `${WORKSPACE}/scene.blend` }), "deny");
  assert.equal(judge([...can], "server_lain", "apa_aja", {}), "deny");
});

test("Blender cuma lewat file di folder project, dan selalu minta izin", () => {
  const run = (blend_file: unknown) => judge(["blender"], BLENDER, "execute_blender_code_for_cli", { blend_file });
  assert.equal(run(`${WORKSPACE}/scene.blend`), "ask");
  assert.equal(run(`${WORKSPACE}/../scene.blend`), "deny");
  assert.equal(run("/Users/orang/kerjaan.blend"), "deny");
  assert.equal(run("scene.blend"), "deny");
  assert.equal(run(undefined), "deny");
  assert.equal(judge(["blender"], BLENDER, "execute_blender_code", { code: "" }), "deny");
});

test("symlink nggak bisa dipakai buat keluar dari folder project", () => {
  const outside = mkdtempSync(`${tmpdir()}/duo-`);
  const link = `${WORKSPACE}/.tes-symlink-${process.pid}`;
  symlinkSync(outside, link);
  try {
    assert.equal(judge(["blender"], BLENDER, "execute_blender_code_for_cli", { blend_file: `${link}/a.blend` }), "deny");
  } finally {
    unlinkSync(link);
    rmdirSync(outside);
  }
});

test("ElevenLabs: cek harga gratis, generate minta izin, selain audio ditolak", () => {
  const gen = (input: Record<string, unknown>) => judge(["audio"], ELEVEN, "creative_generate_in_flow", input);
  assert.equal(gen({ node_type: "sfx", estimate_only: true }), "allow");
  assert.equal(gen({ node_type: "sfx" }), "ask");
  assert.equal(gen({ node_type: "sfx", estimate_only: "true" }), "ask");
  assert.equal(gen({ node_type: "video-generation" }), "deny");
  assert.equal(judge(["audio"], ELEVEN, "creative_generate_speech", {}), "ask");
  assert.equal(judge(["audio"], ELEVEN, "creative_generate_video", {}), "deny");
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

test("aksi Claude dikelompokin, dan yang punya izin sendiri nggak bisa diselipin", () => {
  const studio = (tool: string, input = {}) => classify(`mcp__${STUDIO}__${tool}`, input);
  assert.equal(studio("save_place").kind, "save");
  assert.equal(studio("start_stop_play").kind, "play");
  assert.equal(studio("open_cloud_invoke", { files: [{ path: "/a.glb" }] }).kind, "upload");
  assert.equal(studio("open_cloud_invoke", { method: "GET" }).kind, "cloud");
  assert.match(studio("execute_luau", { code: "game:GetService('AssetService'):SavePlaceAsync()" }).deny!, /Save/);
  assert.match(studio("execute_luau", { code: "AssetService:CreateAssetAsync(x)" }).deny!, /upload/);
  assert.ok(studio("request_permission_change").deny);
  assert.deepEqual(studio("execute_luau", { code: "Instance.new('Part')" }), { kind: "studio", flags: [] });
  assert.match(studio("execute_luau", { code: "part:Destroy()" }).flags[0]!, /ngehapus/);
  assert.equal(classify("Read", { file_path: "/etc/hosts" }).kind, "file");
});

test("nama file audio dibersihin", () => {
  assert.equal(slug("Pintu Buka.mp3"), "pintu-buka");
  assert.equal(slug("../../etc/passwd"), "etc-passwd");
  assert.equal(slug("..."), "audio");
});
