import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  type CanUseTool, createSdkMcpServer, forkSession, getSessionMessages, listSessions, type McpSdkServerConfigWithInstance, type Options, query, type SDKUserMessage, tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { ActionClaim, Capability, ChatLine, OldChat, ProgressItem, Role } from "../shared.ts";
import type { ConsultInput, Job, Outcome, RunContext, Worker } from "./agents.ts";
import { CLAUDE_BIN, STUDIO, STUDIO_COMMAND, STUDIO_READ_TOOLS, WORKSPACE, agentEnv } from "./config.ts";
import { BadAction } from "./errors.ts";
import { cleanText, lastAnswers, lastTurns, newestFirst, titleOf } from "./history.ts";
import { readImage, saveImage } from "./images.ts";
import { classify, insideWorkspace } from "./policy.ts";
import type { StudioProbe } from "./studio.ts";

const DUO = "duo";
const EXPLAIN = `mcp__${DUO}__jelasin_aksi`;
const PROGRESS = `mcp__${DUO}__lapor_progres`;
const OPERATE = `mcp__${DUO}__jalanin_operasi`;
const STUCK = `mcp__${DUO}__lapor_kendala`;
const FILE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

/** Ikut dikirim di tiap tugas, karena di sesi yang dilanjutin aturan ini gampang kelupaan. */
const RULES = `Aturan izin:
Baca dan nulis file nggak perlu dijelasin dulu. App yang ngecek foldernya, dan nanya owner sekali per folder kalau belum diizinin.
Aksi yang ngubah Studio, upload, Play, atau Save minta izin owner, satu izin buat satu aksi. Tepat sebelum aksi itu, panggil ${EXPLAIN} dan jelasin dampaknya pakai bahasa manusia. Tanpa itu app langsung nolak. Jangan panggil itu buat baca.
Kamu nggak punya terminal. Tes, backup, dan checksum lewat ${OPERATE}. Jangan bilang tes lolos atau backup jadi kalau tool itu nggak bilang begitu, soalnya app ngecek sendiri.
Kalau ketahan karena alat, panggil ${STUCK}. Jangan ngakalin izin.
Di awal kerja dan tiap ganti langkah, panggil ${PROGRESS} dengan daftar langkahmu. Owner lihat itu langsung, jadi tandain selesai cuma kalau beneran selesai.
Save, Play, dan upload punya izin sendiri, jadi jangan diselipin di kode. Publish nggak boleh.`;

const STUDIO_RULES = `Aturan Studio:
Mulai dengan list_roblox_studios, list_roblox_skills, dan get_best_practices. Kalau place yang kebuka nggak jelas cocok sama brief, berhenti dan tulis itu di laporan.
Buat ngecek doang, pakai tool baca: search_game_tree, inspect_instance, script_read, script_grep, screen_capture. execute_luau cuma buat ngubah.
Satu perubahan yang utuh dikerjain dalam satu execute_luau, dibungkus ChangeHistoryService:TryBeginRecording dan FinishRecording dengan nama yang jelas, supaya bisa di-undo sekali tekan. Kalau objek tujuannya udah ada, batalin dan laporin.
Buat ngedit script yang udah ada, pakai multi_edit.
Buat masukin model atau audio dari file, ikutin skill rbx-import-asset. Upload bikin aset permanen, jadi upload tiap file sekali aja.`;

export function claudeOptions(role: Pick<Role, "instructions" | "model">, can: Capability[]): Options {
  const studio = can.includes("studio_read") || can.includes("studio_edit");
  return {
    cwd: WORKSPACE,
    env: agentEnv(),
    pathToClaudeCodeExecutable: CLAUDE_BIN,
    model: role.model ?? process.env.CLAUDE_MODEL,
    // File di workspace ditulis AI, jadi nggak boleh bisa ngubah config atau hook.
    settingSources: [],
    strictMcpConfig: true,
    tools: can.includes("files") ? ["Read", "Write", "Edit", "Glob", "Grep"] : ["Read", "Glob", "Grep"],
    allowedTools: studio ? STUDIO_READ_TOOLS.map((t) => `mcp__${STUDIO}__${t}`) : [],
    mcpServers: studio ? { [STUDIO]: { type: "stdio", command: STUDIO_COMMAND, args: [] } } : {},
    systemPrompt: { type: "preset", preset: "claude_code", append: role.instructions },
    permissionMode: can.includes("files") ? "acceptEdits" : "default",
  };
}

/** Penjelasan aksi dari Claude, dipakai sekali buat aksi berikutnya. */
export function explainer(progress?: (items: ProgressItem[]) => void, ctx?: Pick<RunContext, "operate" | "stuck">) {
  let next: ActionClaim | null = null;
  const names = (what: string) => z.array(z.string().max(300)).max(40).describe(what);
  const server: McpSdkServerConfigWithInstance = createSdkMcpServer({
    name: DUO,
    tools: [
      tool(
        "jelasin_aksi",
        "Jelasin satu aksi yang mau dijalanin tepat setelah ini. Owner baca ini buat mutusin izin.",
        {
          summary: z.string().min(5).max(200).describe("Satu kalimat, misalnya: Tambah satu lampu uji di Workspace"),
          adds: names("Objek yang ditambah, dengan path lengkap"),
          changes: names("Objek yang diubah"),
          removes: names("Objek yang dihapus"),
          rollback: z.string().min(3).max(400).describe("Cara balikinnya, atau bilang kalau nggak bisa"),
        },
        async (claim) => {
          next = claim;
          return { content: [{ type: "text" as const, text: "Dicatat. Jalanin aksinya sekarang." }] };
        },
      ),
      tool(
        "lapor_progres",
        "Tampilin daftar langkah kerja ke owner. Kirim seluruh daftar tiap kali ada yang berubah.",
        { items: z.array(z.object({ text: z.string().min(2).max(120), status: z.enum(["done", "active", "todo"]) })).min(1).max(12) },
        async ({ items }) => {
          progress?.(items);
          return { content: [{ type: "text" as const, text: "Ditampilin." }] };
        },
      ),
      ...(ctx?.operate ? [
        tool(
          "jalanin_operasi",
          `Jalanin satu operasi lokal lewat app. App yang ngecek izin, sandbox, dan nyatet hasilnya. Nggak ada shell dan nggak ada jaringan.
- python, luau, node: jalanin script dari workspace. "inputs" itu folder atau file yang boleh dibaca. Hasil ditulis ke env DUO_OUT, dan cuma ke situ. Biar owner lihat kemajuannya, print "PROGRESS 12/486".
- backup: salin "paths" ke tempat aman dan cek SHA256-nya. Pakai ini, jangan bikin script backup.
- checksum: SHA256 dari "paths", bisa dibandingin sama "expect" (nama file ke hash).
- inspect: cek ZIP, JSON, dan CSV di "paths".
- media: grafik dari CSV lewat "chart", atau lembar perbandingan lewat "images".
- report: laporan dari eksekusi yang udah kecatat.
Script yang berubah minta izin lagi, jadi rapihin dulu sebelum dijalanin.`,
          {
            op: z.enum(["python", "luau", "node", "backup", "checksum", "inspect", "media", "report"]),
            script: z.string().max(1_000).optional(), args: z.array(z.string().max(1_000)).max(30).optional(), inputs: z.array(z.string().max(1_000)).max(20).optional(),
            output: z.string().max(1_000).optional().describe("Folder hasil di workspace. Kosongin buat folder baru."), timeout: z.number().int().min(5).max(900).optional(),
            paths: z.array(z.string().max(1_000)).max(200).optional(), expect: z.record(z.string(), z.string()).optional(), label: z.string().max(120).optional(),
            chart: z.object({ file: z.string(), x: z.string(), y: z.array(z.string()).min(1).max(6) }).optional(),
            images: z.array(z.object({ path: z.string(), label: z.string() })).max(24).optional(),
          },
          async (input) => ({ content: [{ type: "text" as const, text: await ctx.operate!(input) }] }),
        ),
        tool(
          "lapor_kendala",
          "Laporin kalau kamu nggak bisa lanjut karena alat, izin, paket, atau koneksi. Bukan buat kerjaan yang susah. Sesudah ini tulis laporan dan selesai.",
          { apa: z.string().min(5).max(500), butuh: z.string().min(5).max(300).describe("Tindakan paling kecil yang dibutuhin dari owner") },
          async ({ apa, butuh }) => {
            ctx.stuck?.(apa, butuh);
            return { content: [{ type: "text" as const, text: "Dicatat. Tulis laporanmu, lalu selesai." }] };
          },
        ),
      ] : []),
    ],
  });
  return { server, take: () => [next, (next = null)][0] };
}

/** Semua peran yang jalan lewat Claude Agent SDK. */
export class ClaudeAgent implements Worker {
  constructor(private probe: StudioProbe) {}

  /** Koneksi Studio dicek waktu sesi mulai, jadi di sini cukup konektornya ada. */
  async status(role: Role) {
    return role.can.some((c) => c.startsWith("studio")) && !existsSync(STUDIO_COMMAND)
      ? { state: "unavailable" as const, note: "Roblox Studio nggak ketemu di Mac ini." }
      : { state: "ready" as const, note: "" };
  }

  async work({ stage, role, prompt, images }: Job, ctx: RunContext): Promise<Outcome> {
    const can = role.can.filter((c) => stage.tools.includes(c));
    const studio = can.includes("studio_read") || can.includes("studio_edit");
    const { server, take } = explainer((items) => ctx.log("progress", JSON.stringify(items)), ctx);
    const files = new Set<string>();

    const canUseTool: CanUseTool = async (name, input, { signal, toolUseID }) => {
      const no = (message: string) => ({ behavior: "deny" as const, message });
      if (name.startsWith(`mcp__${STUDIO}__`) && !can.includes("studio_edit")) return no("Tahap ini cuma boleh baca Studio.");
      const file = await untilAborted(signal, ctx.file(name, input, true, toolUseID).then((f) => f ?? { ok: false, none: true }));
      if (!("none" in file)) return file.ok ? { behavior: "allow", updatedInput: input } : no(file.note ?? "Akses filenya ditolak.");
      const { kind, flags, deny } = classify(name, input);
      if (deny) return no(deny);
      const claim = take();
      if (!claim) return no(`Panggil ${EXPLAIN} dulu, terus ulangi aksinya.`);
      const inStudio = name.startsWith(`mcp__${STUDIO}__`);
      const uploads = kind === "upload" && Array.isArray(input.files) ? (input.files as { path?: unknown }[]) : null;
      const answer = await untilAborted(signal, ctx.act({
        callId: toolUseID, tool: name.replace(/^mcp__.+?__/, ""), kind, input, claim, flags,
        target: inStudio ? () => this.probe.target(input) : async () => fileTarget(name, input),
        ...(name.endsWith("__multi_edit") && { baseline: () => this.probe.script(input) }),
        ...(uploads && { baseline: async () => uploads.map((f) => fingerprint(String(f.path))).join(",") }),
      }));
      return answer.ok ? { behavior: "allow", updatedInput: input } : no(answer.note ? `Aksinya nggak dijalanin: ${answer.note}` : "Owner nolak aksi ini.");
    };

    const options: Options = {
      ...claudeOptions(role, can),
      allowedTools: [...(claudeOptions(role, can).allowedTools ?? []), EXPLAIN, PROGRESS, OPERATE, STUCK],
      env: { ...agentEnv(), MCP_TOOL_TIMEOUT: "3600000" },
      hooks: fileGate(ctx),
      mcpServers: { ...claudeOptions(role, can).mcpServers, [DUO]: server },
      canUseTool,
    };
    const refs = images.length ? "\n\nGambar yang dilampirin itu referensi dari owner." : "";
    const text = `${prompt}${refs}\n\n${RULES}${studio ? `\n\n${STUDIO_RULES}` : ""}\n\nTutup dengan laporan singkat: apa yang dibuat, di file atau instance mana, dan apa yang belum diuji.`;
    const report = await run(text, images, stage.session, options, ctx, { needStudio: studio, onWrite: (path) => files.add(path) });
    if (!report) throw new Error(`${role.name} selesai tanpa laporan.`);
    return { report, files: [...files].filter((f) => insideWorkspace(f) && existsSync(f)), clips: [] };
  }

  consult({ role, prompt, images, session }: ConsultInput, ctx: RunContext): Promise<string> {
    const options: Options = {
      ...claudeOptions({ ...role, instructions: `${role.instructions}\nKamu lagi ngobrol, bukan ngerjain tahap. Kamu cuma bisa baca. Jawab singkat, dan jangan ngaku udah ngerjain sesuatu.` }, role.can.filter((c) => c === "studio_read")),
      canUseTool: async () => ({ behavior: "deny", message: "Obrolan cuma bisa baca." }),
      hooks: fileGate(ctx),
    };
    return run(prompt, images, session, options, ctx);
  }

  async oldChats(): Promise<OldChat[]> {
    const all = await listSessions({ limit: 200, includeProgrammatic: true });
    return all
      .filter((s) => s.cwd !== WORKSPACE && !s.archived && !s.customTitle?.endsWith(COPY))
      .map((s) => ({ id: s.sessionId, title: titleOf(s.customTitle, s.summary), folder: s.cwd ?? "", at: s.lastModified }))
      .sort(newestFirst);
  }

  async transcript(id: string, max: number) {
    const old = (await this.oldChats()).find((c) => c.id === id);
    if (!old) throw new BadAction("Chat-nya nggak ketemu.");
    const lines: (ChatLine & { at: number })[] = [];
    for (const m of await getSessionMessages(id, { dir: old.folder })) {
      if (m.parent_tool_use_id) continue;
      const text = textOf((m.message as { content?: unknown }).content).trim();
      const at = Date.parse((m as { timestamp?: string }).timestamp ?? "") || old.at;
      if (text) lines.push({ lane: m.type === "user" ? "lu" : "claude", text, at });
    }
    return { title: old.title, at: old.at, lines: lines.slice(-max * 2), partial: lines.length > max * 2 };
  }

  async adopt(id: string, role: Role) {
    const old = (await this.oldChats()).find((c) => c.id === id);
    if (!old) throw new BadAction("Chat-nya nggak ketemu.");
    const lines: ChatLine[] = [];
    for (const m of await getSessionMessages(id, { dir: old.folder })) {
      if (m.parent_tool_use_id) continue;
      const text = cleanText(textOf((m.message as { content?: unknown }).content));
      if (text) lines.push({ lane: m.type === "user" ? "lu" : role.id, text });
    }
    const { sessionId } = await forkSession(id, { dir: old.folder, title: old.title + COPY });
    return { session: sessionId, title: old.title, lines: lastTurns(lastAnswers(lines)) };
  }
}

/**
 * Tiap tool file lewat broker dulu, termasuk yang di workspace, jadi pencabutan langsung kerasa. Yang butuh
 * owner diterusin ke canUseTool. Di obrolan nggak ada yang bisa ditanyain, jadi langsung ditolak di sana.
 */
const fileGate = (ctx: RunContext): Options["hooks"] => ({
  PreToolUse: [{
    matcher: FILE_TOOLS.join("|"),
    hooks: [async (e) => {
      if (e.hook_event_name !== "PreToolUse") return {};
      const a = await ctx.file(e.tool_name, e.tool_input as Record<string, unknown>, false);
      if (!a) return {};
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: a.ok ? "allow" : a.ask ? "ask" : "deny", permissionDecisionReason: a.note } };
    }],
  }],
});

/** Kalau SDK ngebatalin permintaan izinnya sendiri, jangan nunggu owner selamanya. */
const untilAborted = <T extends { ok: boolean; note?: string }>(signal: AbortSignal, p: Promise<T>): Promise<T | { ok: false; note?: string }> =>
  signal.aborted ? Promise.resolve({ ok: false }) : Promise.race([p, new Promise<{ ok: false }>((r) => signal.addEventListener("abort", () => r({ ok: false }), { once: true }))]);

function fileTarget(name: string, input: Record<string, unknown>) {
  const path = String(input.file_path ?? input.path ?? "");
  if (!path) throw new Error("Targetnya nggak jelas, jadi nggak bisa diizinin.");
  return { key: `${name}:${path}`, label: `${name} · ${path}` };
}

/** Isi file yang mau diupload. Kalau berubah setelah diizinin, izinnya hangus. */
function fingerprint(path: string): string {
  if (!existsSync(path)) throw new Error(`File yang mau diupload nggak ada: ${path}`);
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Penanda salinan buatan app, biar nggak dobel di daftar chat lama. */
const COPY = " (Duo Studio)";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n")
      : "";

/** Satu pesan user, dengan gambar kalau ada. */
async function* message(text: string, images: string[]): AsyncGenerator<SDKUserMessage> {
  const pictures = images.map((name) => {
    const { mime, data } = readImage(name);
    return { type: "image" as const, source: { type: "base64" as const, media_type: mime, data } };
  });
  yield { type: "user", parent_tool_use_id: null, message: { role: "user", content: [...pictures, { type: "text", text }] } };
}

/** Jalanin satu giliran Claude sampai selesai, balikin teks penutupnya. */
async function run(text: string, images: string[], session: string | null, options: Options, ctx: RunContext, more: { needStudio?: boolean; onWrite?: (path: string) => void } = {}): Promise<string> {
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  ctx.signal.addEventListener("abort", abort);
  try {
    let report = "";
    let writing = "";
    /** Hasil baca file nggak dicatat, cuma hasil dari Studio. */
    const studioCall = new Set<string>();
    const prompt = images.length ? message(text, images) : text;
    for await (const msg of query({ prompt, options: { ...options, abortController, resume: session ?? undefined, includePartialMessages: !!ctx.partial } })) {
      if (msg.type === "system" && msg.subtype === "init") {
        ctx.remember(msg.session_id);
        const studio = msg.mcp_servers.find((s) => s.name === STUDIO);
        if (more.needStudio && studio?.status === "failed") throw new Error("Claude nggak bisa nyambung ke Roblox Studio.");
      }
      if (msg.type === "stream_event" && !msg.parent_tool_use_id) {
        if (msg.event.type === "message_start") writing = "";
        if (msg.event.type === "content_block_delta" && msg.event.delta.type === "text_delta") ctx.partial?.((writing += msg.event.delta.text));
      }
      if (msg.type === "assistant" && !msg.parent_tool_use_id) {
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text.trim()) ctx.log("message", block.text);
          if (block.type === "tool_use") {
            const input = block.input as Record<string, unknown>;
            if (block.name.startsWith(`mcp__${STUDIO}__`)) studioCall.add(block.id);
            if (![EXPLAIN, PROGRESS, OPERATE, STUCK].includes(block.name)) ctx.log("tool", describeTool(block.name, input), { id: block.id, detail: detailOf(block.name, input) });
            if ((block.name === "Write" || block.name === "Edit") && typeof input.file_path === "string") more.onWrite?.(input.file_path);
          }
        }
      }
      if (msg.type === "user" && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (block.type !== "tool_result") continue;
          const said = textOf(block.content);
          ctx.done(block.tool_use_id, !block.is_error, said);
          if (block.is_error) ctx.detail?.(block.tool_use_id, /EPERM|EACCES|operation not permitted|permission denied/i.test(said) ? `macOS nolak akses ini. ${said}` : `Gagal: ${said}`);
          else if (studioCall.has(block.tool_use_id)) ctx.detail?.(block.tool_use_id, said);
          if (!Array.isArray(block.content)) continue;
          for (const c of block.content) {
            if (c.type !== "image" || c.source.type !== "base64") continue;
            const name = saveImage(c.source.data, c.source.media_type);
            if (name) ctx.log("image", name);
          }
        }
      }
      if (msg.type === "result") {
        const used = Object.values(msg.modelUsage ?? {});
        // Angkanya kumulatif buat sesi ini, jadi ngeganti yang lama, bukan ditambah.
        ctx.usage({
          input: used.reduce((n, u) => n + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens, 0),
          output: used.reduce((n, u) => n + u.outputTokens, 0),
          cost: msg.total_cost_usd,
        }, "set");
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

/** Isi teknis yang berguna buat owner: perubahan file dan kode Studio. */
function detailOf(name: string, input: Record<string, unknown>): string | undefined {
  if (name === "Edit") return `${String(input.old_string ?? "").replace(/^/gm, "- ")}\n${String(input.new_string ?? "").replace(/^/gm, "+ ")}`;
  if (name === "Write") return String(input.content ?? "");
  if (typeof input.code === "string") return input.code;
  return undefined;
}

export function describeTool(name: string, input: Record<string, unknown>): string {
  const short = name.replace(/^mcp__.+?__/, "");
  const target = input.file_path ?? input.pattern;
  if (typeof target === "string") return `${short} ${target.replace(`${WORKSPACE}/`, "")}`;
  const json = JSON.stringify(input);
  return json === "{}" ? short : `${short} ${json.slice(0, 200)}`;
}
