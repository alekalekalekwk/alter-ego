import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
/** Folder game yang dibaca dan ditulis AI. */
/** Tes nggak pernah boleh nyentuh data asli, walau lupa ngasih foldernya. */
const home = process.env.NODE_TEST_CONTEXT ? mkdtempSync(`${tmpdir()}/duo-tes-`) : ROOT;
export const WORKSPACE = resolve(process.env.DUO_WORKSPACE || `${home}/workspace`);
export const DATA = resolve(process.env.DUO_DATA || `${home}/data`);
/** 0 artinya pilih port kosong sendiri. Dipakai app desktop. */
export const PORT = Number(process.env.PORT ?? 4317);
export const WEB = process.env.DUO_WEB ?? `${ROOT}/web/dist`;
/** Program Claude yang dibawa app desktop. Kosong kalau jalan dari source. */
export const CLAUDE_BIN = process.env.DUO_CLAUDE_BIN;
mkdirSync(`${DATA}/images`, { recursive: true });
mkdirSync(`${DATA}/media`, { recursive: true });
mkdirSync(WORKSPACE, { recursive: true });

export const STUDIO = "Roblox_Studio";
export const STUDIO_COMMAND = "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP";

/** Tool Studio yang cuma baca. Selain ini, Claude wajib minta izin dan ChatGPT nggak dapet sama sekali. */
export const STUDIO_READ_TOOLS = [
  "list_roblox_studios",
  "get_studio_state",
  "search_game_tree",
  "inspect_instance",
  "script_read",
  "script_grep",
  "script_search",
  "screen_capture",
  "get_console_output",
  "get_best_practices",
  "list_roblox_skills",
  "get_roblox_skill",
];

/** Server MCP resmi Blender, dibawa ekstensi Blender di Claude Desktop. */
export const BLENDER = "Blender";
export const BLENDER_APP = process.env.BLENDER_PATH ?? "/Applications/Blender.app/Contents/MacOS/Blender";
export const BLENDER_COMMAND =
  process.env.BLENDER_MCP ??
  `${homedir()}/Library/Application Support/Claude/Claude Extensions/ant.dir.gh.blender.blender-mcp/.venv/bin/blender-mcp`;

/** Nama ElevenLabs di config Codex. Login-nya disimpan Codex, jadi namanya harus sama. */
export const ELEVEN = "elevencreative";

/**
 * Env buat proses AI. Variabel Claude/Anthropic/OpenAI dibuang supaya selalu pakai
 * login langganan di Mac ini, bukan API key atau sesi lain yang kebetulan aktif.
 */
export function agentEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_|ELECTRON_|DUO_)/.test(e[0]),
    ),
  );
}
