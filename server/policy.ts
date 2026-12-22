import { realpathSync } from "node:fs";
import { basename, dirname, sep } from "node:path";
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

/** Apa yang boleh dilakuin ChatGPT. Yang nggak dikenal selalu ditolak. */
export function judge(server: string, tool: string, input: Record<string, unknown>): Verdict {
  if (server === STUDIO) return STUDIO_READ_TOOLS.includes(tool) ? "allow" : "deny";
  if (server === BLENDER) {
    if (BLENDER_FREE.includes(tool)) return "allow";
    return tool === BLENDER_RUN && insideWorkspace(String(input.blend_file ?? "")) ? "ask" : "deny";
  }
  if (server === ELEVEN) {
    if (ELEVEN_FREE.includes(tool)) return "allow";
    if (!ELEVEN_PAID.includes(tool)) return "deny";
    if (tool === "creative_generate_in_flow" && !AUDIO_NODES.includes(String(input.node_type))) return "deny";
    return input.estimate_only === true ? "allow" : "ask";
  }
  return "deny";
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
