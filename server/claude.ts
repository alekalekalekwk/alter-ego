import { type CanUseTool, type Options, query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Task } from "../shared.ts";
import { type Ask, agreedBrief, type Builder, type ChatAnswer, type ChatInput, type Chatter, type RunContext } from "./agents.ts";
import { STUDIO, STUDIO_COMMAND, STUDIO_READ_TOOLS, WORKSPACE, agentEnv } from "./config.ts";
import { readImage, saveImage } from "./images.ts";

const ROLE = `Kamu programmer game Roblox di tim kecil. Lead art director-nya ChatGPT: dia yang nulis brief dan review hasil kamu.
Model 3D dan audio juga dibikin ChatGPT, kamu yang masukin ke game. Jangan bikin gantinya sendiri.
Kerjain persis sesuai brief, jangan nambah fitur. Tulis file di folder project ini saja.
Kamu nggak punya terminal. Kalau ada yang nggak bisa kamu tes, bilang terus terang di laporan.
Kalau pemilik game nolak izin sebuah tool, jangan cari jalan lain buat efek yang sama.
Tutup dengan laporan singkat bahasa Indonesia: apa yang dibuat, di file atau instance mana, dan apa yang belum dites.`;

/** Ikut dikirim di tiap tugas, karena di sesi yang dilanjutin aturan ini gampang kelupaan. */
const STUDIO_RULES = `Aturan Studio:
Setiap execute_luau minta izin pemilik game. Buat ngecek doang, pakai tool baca: search_game_tree, inspect_instance, script_read, script_grep, screen_capture. execute_luau cuma buat ngubah.
Satu perubahan yang utuh dikerjain dalam satu execute_luau, dibungkus ChangeHistoryService:TryBeginRecording dan FinishRecording dengan nama yang jelas, supaya bisa di-undo sekali tekan.
Buat ngedit script yang udah ada, pakai multi_edit.`;

const STUDIO_NOTE = `Kamu nyambung ke Roblox Studio. Mulai dengan list_roblox_studios, list_roblox_skills, dan get_best_practices.
Kalau place yang kebuka nggak jelas cocok sama brief, berhenti dan tulis itu di laporan, jangan ngubah apa pun.
Buat masukin model atau audio dari file, ikutin skill rbx-import-asset. Upload bikin aset permanen, jadi upload tiap file sekali aja.`;

/** Upload ke Roblox bikin aset permanen, jadi izinnya selalu satu-satu. */
const PERMANENT = new Set(["open_cloud_invoke", "upload_image", "store_image"].map((t) => `mcp__${STUDIO}__${t}`));

export function claudeOptions(useStudio: boolean): Options {
  return {
    cwd: WORKSPACE,
    env: agentEnv(),
    model: process.env.CLAUDE_MODEL,
    // File di workspace ditulis AI, jadi nggak boleh bisa ngubah config atau hook.
    settingSources: [],
    strictMcpConfig: true,
    tools: ["Read", "Write", "Edit", "Glob", "Grep"],
    allowedTools: useStudio ? STUDIO_READ_TOOLS.map((t) => `mcp__${STUDIO}__${t}`) : [],
    mcpServers: useStudio ? { [STUDIO]: { type: "stdio", command: STUDIO_COMMAND, args: [] } } : {},
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: useStudio ? `${ROLE}\n${STUDIO_NOTE}` : ROLE,
    },
    permissionMode: "acceptEdits",
  };
}

const CHAT_ROLE = `Kamu programmer game Roblox di tim kecil. Kamu ngobrol dengan pemilik game pakai bahasa Indonesia santai, singkat dan langsung ke inti.
Kamu satu ruang obrolan sama ChatGPT, lead art director-nya. Isi obrolan dengan ChatGPT ikut dikasih ke kamu.
Di obrolan ini kamu cuma bisa baca file project dan Roblox Studio. Kalau ada yang perlu dikerjain, saranin bikin task, jangan ngaku udah ngerjain.
Buat pertanyaan soal Studio, mulai dengan list_roblox_studios.`;

export class ClaudeBuilder implements Builder, Chatter {
  constructor(private ask: Ask) {}

  async build(task: Task, ctx: RunContext): Promise<string> {
    const canUseTool: CanUseTool = async (tool, input, { signal }) => {
      const { ok, note } = await this.ask(task, "claude", { tool, input, onceOnly: PERMANENT.has(tool) }, signal);
      if (ok) return { behavior: "allow", updatedInput: input };
      return { behavior: "deny", message: note ? `Pemilik game nolak aksi ini dan bilang: ${note}` : "Pemilik game nolak aksi ini." };
    };

    const brief = `Brief yang udah disetujui pemilik game:\n\n${agreedBrief(task)}`;
    const assets = task.craft
      ? `\n\nAset dari ChatGPT, path relatif dari ${WORKSPACE}:\n\n${task.craft.files.map((f) => `- ${f}`).join("\n")}\n\nCatatan aset:\n\n${task.craft.report}`
      : "";
    const job = task.note
      ? `Hasil terakhir perlu direvisi:\n\n${task.note}`
      : task.report
        ? "ChatGPT baru ngubah asetnya. Pakai versi barunya, dan sesuaikan bagian kamu kalau perlu."
        : "Kerjain sekarang.";
    const images = task.builderSession ? [] : (task.images ?? []);
    const refs = images.length ? "\n\nGambar yang dilampirin itu referensi dari pemilik game." : "";

    const report = await run(`${brief}${assets}${refs}\n\n${job}${task.useStudio ? `\n\n${STUDIO_RULES}` : ""}`, images, task.builderSession, { ...claudeOptions(task.useStudio), canUseTool }, ctx, task.useStudio);
    if (!report) throw new Error("Claude selesai tanpa laporan.");
    return report;
  }

  async chat(input: ChatInput, ctx: RunContext): Promise<ChatAnswer> {
    const prompt = input.context ? `${input.context}\n\n---\n\nPesan pemilik game:\n\n${input.text}` : input.text;
    const options: Options = {
      ...claudeOptions(true),
      tools: ["Read", "Glob", "Grep"],
      systemPrompt: { type: "preset", preset: "claude_code", append: CHAT_ROLE },
      permissionMode: "default",
      canUseTool: async () => ({ behavior: "deny", message: "Obrolan cuma bisa baca. Saranin bikin task." }),
    };
    // Teksnya udah masuk obrolan lewat ctx.log selama Claude ngejawab.
    await run(prompt, input.images, input.session, options, ctx);
    return { text: "", proposal: null, artDirection: null };
  }
}

/** Satu pesan user, dengan gambar kalau ada. */
async function* message(text: string, images: string[]): AsyncGenerator<SDKUserMessage> {
  const pictures = images.map((name) => {
    const { mime, data } = readImage(name);
    return { type: "image" as const, source: { type: "base64" as const, media_type: mime, data } };
  });
  yield { type: "user", parent_tool_use_id: null, message: { role: "user", content: [...pictures, { type: "text", text }] } };
}

/** Jalanin satu giliran Claude sampai selesai, balikin teks penutupnya. */
async function run(text: string, images: string[], session: string | null, options: Options, ctx: RunContext, needStudio = false): Promise<string> {
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  ctx.signal.addEventListener("abort", abort);
  try {
    let report = "";
    const prompt = images.length ? message(text, images) : text;
    for await (const msg of query({ prompt, options: { ...options, abortController, resume: session ?? undefined } })) {
      if (msg.type === "system" && msg.subtype === "init") {
        ctx.remember(msg.session_id);
        const studio = msg.mcp_servers.find((s) => s.name === STUDIO);
        if (needStudio && studio?.status === "failed") throw new Error("Claude nggak bisa nyambung ke Roblox Studio.");
      }
      if (msg.type === "assistant" && !msg.parent_tool_use_id) {
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text.trim()) ctx.log("message", block.text);
          if (block.type === "tool_use") ctx.log("tool", describeTool(block.name, block.input as Record<string, unknown>));
        }
      }
      if (msg.type === "user" && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (block.type !== "tool_result" || !Array.isArray(block.content)) continue;
          for (const c of block.content) {
            if (c.type !== "image" || c.source.type !== "base64") continue;
            const name = saveImage(c.source.data, c.source.media_type);
            if (name) ctx.log("image", name);
          }
        }
      }
      if (msg.type === "result") {
        if (msg.subtype !== "success") throw new Error(msg.errors.join("\n") || `Claude berhenti: ${msg.subtype}`);
        if (msg.is_error) throw new Error(msg.result);
        report = msg.result;
      }
    }
    ctx.signal.throwIfAborted();
    return report;
  } finally {
    ctx.signal.removeEventListener("abort", abort);
  }
}

export function describeTool(name: string, input: Record<string, unknown>): string {
  const short = name.replace(/^mcp__.+?__/, "");
  const target = input.file_path ?? input.pattern;
  if (typeof target === "string") return `${short} ${target.replace(`${WORKSPACE}/`, "")}`;
  const json = JSON.stringify(input);
  return json === "{}" ? short : `${short} ${json.slice(0, 200)}`;
}
