import { realpathSync } from "node:fs";
import { basename, dirname, sep } from "node:path";
import type { ActionKind, Capability } from "../shared.ts";
import { BLENDER, ELEVEN, STUDIO, STUDIO_READ_TOOLS, WORKSPACE } from "./config.ts";

/** Blender cuma lewat proses latar (`_for_cli`), jadi scene yang lagi kebuka di layar nggak kesentuh. */
export const BLENDER_RUN = "execute_blender_code_for_cli";
export const BLENDER_FREE = ["search_api_docs", "search_manual_docs", "get_python_api_docs"];

export const ELEVEN_PAID = ["creative_generate_in_flow", "creative_generate_speech"];
export const ELEVEN_FREE = [
  "creative_plan_game_assets",
  "creative_list_voices",
  "creative_get_model_guide",
  "creative_get_flow_run_status",
  "account_get_usage",
];
const AUDIO_NODES = ["sfx", "music", "tts"];

export type Verdict = "allow" | "ask" | "deny";

/** Apa yang boleh dilakuin peran lewat Codex. Yang nggak dikenal selalu ditolak. */
export function judge(can: Capability[], server: string, tool: string, input: Record<string, unknown>): Verdict {
  if (server === STUDIO) return can.includes("studio_read") && STUDIO_READ_TOOLS.includes(tool) ? "allow" : "deny";
  if (server === BLENDER && can.includes("blender")) {
    if (BLENDER_FREE.includes(tool)) return "allow";
    return tool === BLENDER_RUN && insideWorkspace(String(input.blend_file ?? "")) ? "ask" : "deny";
  }
  if (server === ELEVEN && can.includes("audio")) {
    if (ELEVEN_FREE.includes(tool)) return "allow";
    if (!ELEVEN_PAID.includes(tool)) return "deny";
    if (tool === "creative_generate_in_flow" && !AUDIO_NODES.includes(String(input.node_type))) return "deny";
    return input.estimate_only === true ? "allow" : "ask";
  }
  return "deny";
}

const KINDS: Record<string, ActionKind> = {
  open_cloud_invoke: "cloud", upload_image: "upload", store_image: "upload",
  save_place: "save", start_stop_play: "play", character_navigation: "play", user_keyboard_input: "play", user_mouse_input: "play",
  open_place: "other", close_place: "other", subagent: "other", open_plugin: "other",
};
/** Ini bisa ngubah aturan izin Studio atau ngirim kerjaan ke luar pengawasan app. */
const NEVER = ["request_permission_change", "create_skill", "edit_skill", "submit_feedback"];

/** Yang punya izin sendiri nggak boleh diselipin di kode. */
const SEPARATE: [RegExp, string][] = [
  [/\b(SavePlace(Async)?|SaveToRoblox)\b/, "Save"],
  [/\bPublish\w*\b/, "Publish"],
  [/\b(CreateAsset(Version)?Async|PromptCreateAssetAsync|CreatePlace\w*)\b/, "upload aset"],
];
const RISKY: [RegExp, string][] = [
  [/[:.](Destroy|Remove|ClearAllChildren)\b|\bDebris\b/, "Kode ini bisa ngehapus objek."],
  [/\b(DataStoreService|GetDataStore|GetOrderedDataStore)\b/, "Kode ini nyentuh data pemain (DataStore)."],
  [/\b(HttpService|RequestAsync|PostAsync)\b/, "Kode ini bisa ngirim data ke internet."],
  [/\b(loadstring|require\s*\(\s*\d+)/, "Kode ini ngejalanin kode dari tempat lain."],
  [/\b(InsertService|LoadAsset)\b/, "Kode ini masukin aset dari Roblox."],
];

/** Kelompokin aksi Claude. `deny` berarti app nolak tanpa nanya owner. */
export function classify(tool: string, input: Record<string, unknown>): { kind: ActionKind; flags: string[]; deny?: string } {
  const [, server, short] = /^mcp__(.+?)__(.+)$/.exec(tool) ?? [];
  if (server !== STUDIO || !short) return { kind: "file", flags: [] };
  if (NEVER.includes(short)) return { kind: "other", flags: [], deny: "App nggak ngizinin tool ini." };
  let kind = KINDS[short] ?? "studio";
  if (kind === "cloud" && Array.isArray(input.files) && input.files.length) kind = "upload";
  const code = JSON.stringify([input.code, input.edits]);
  if (kind === "studio") {
    const hidden = SEPARATE.find(([re]) => re.test(code));
    if (hidden && short === "execute_luau") return { kind, flags: [], deny: `Kodenya kelihatan ngejalanin ${hidden[1]}. Itu punya izin sendiri, jadi keluarin dari kode ini.` };
  }
  const flags = kind === "studio" ? RISKY.filter(([re]) => re.test(code)).map(([, text]) => text) : [];
  if (kind === "upload") flags.push("Upload ke Roblox permanen. Pembatalan nggak ngehapus asetnya.");
  return { kind, flags };
}

/** Cek path beneran ada di folder project, termasuk kalau lewat symlink. File-nya boleh belum ada. */
export function insideWorkspace(path: string): boolean {
  if (!path.startsWith("/")) return false;
  try {
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      real = `${realpathSync(dirname(path))}/${basename(path)}`;
    }
    return real.startsWith(realpathSync(WORKSPACE) + sep);
  } catch {
    return false;
  }
}
