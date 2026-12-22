/** Cek semua sambungan: ChatGPT dan Claude ke Studio, ChatGPT ke Blender dan ElevenLabs. Nggak manggil model atau makan kredit. */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { claudeOptions, explainer } from "./claude.ts";
import { CodexServer } from "./codex.ts";
import { STUDIO } from "./config.ts";
import { connectionProblems, type Tools } from "./director.ts";

const codex = new CodexServer();
let release = () => {};
const hold = new Promise<void>((r) => (release = r));
const q = query({ prompt: (async function* () { await hold; })(), options: {
  ...claudeOptions({ instructions: "", model: null }, ["studio_read"]),
  mcpServers: { ...claudeOptions({ instructions: "", model: null }, ["studio_read"]).mcpServers, duo: explainer().server },
} });

const viaCodex = async (tools: Tools) => (await connectionProblems(codex, tools)).join("\n");
const viaClaude = async (name: string) => {
  for (let i = 0; i < 30; i++) {
    const s = (await q.mcpServerStatus()).find((s) => s.name === name);
    if (s && s.status !== "pending") return s.status === "connected" ? "" : `${name}: ${s.status}`;
    await new Promise((r) => setTimeout(r, 500));
  }
  return `${name} nggak nyambung dalam 15 detik.`;
};

const checks: Record<string, Promise<string>> = {
  "ChatGPT ke Roblox Studio": viaCodex({ studio: true }),
  "ChatGPT ke Blender": viaCodex({ blender: true }),
  "ChatGPT ke ElevenLabs": viaCodex({ audio: true }),
  "Claude ke Roblox Studio": viaClaude(STUDIO),
  "Claude ke penjelas izin": viaClaude("duo"),
};
let failed = false;
for (const [name, check] of Object.entries(checks)) {
  const problem = await check.catch((e) => String(e.message ?? e));
  failed ||= !!problem;
  console.log(problem ? `GAGAL  ${name}: ${problem}` : `OK     ${name}`);
}
release();
q.close();
codex.stop();
process.exit(failed ? 1 : 0);
