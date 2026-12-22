import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual, promisify } from "node:util";
import type { Brief, Craft, Review, Task } from "../shared.ts";
import { type Ask, agreedBrief, type ChatAnswer, type ChatInput, type Chatter, type Director, type RunContext } from "./agents.ts";
import { readArtDirection } from "./art-direction.ts";
import { collectAudio, downloadAudio } from "./audio.ts";
import { type CodexServer, type Json } from "./codex.ts";
import {
  BLENDER, BLENDER_APP, BLENDER_COMMAND, ELEVEN, STUDIO, STUDIO_COMMAND, STUDIO_READ_TOOLS, WORKSPACE,
} from "./config.ts";
import { imagePath, saveImage, snapshotMedia } from "./images.ts";
import { BLENDER_FREE, BLENDER_RUN, ELEVEN_FREE, ELEVEN_PAID, insideWorkspace, judge } from "./policy.ts";

export interface Tools {
  studio?: boolean;
  blender?: boolean;
  audio?: boolean;
}

/** Matiin semua MCP dan plugin bawaan user, kecuali yang diminta, dengan tool yang udah disaring. */
export async function threadConfig(codex: CodexServer, use: Tools) {
  const { config } = await codex.request("config/read", { cwd: WORKSPACE });
  const out: Record<string, Json> = { "features.apps": false, "features.plugins": false };
  for (const name of Object.keys(config.mcp_servers ?? {})) out[`mcp_servers.${name}.enabled`] = false;
  const enable = (name: string, tools: string[], extra: Record<string, Json> = {}) => {
    const all = { ...extra, enabled: true, enabled_tools: tools, default_tools_approval_mode: "prompt" };
    for (const [k, v] of Object.entries(all)) out[`mcp_servers.${name}.${k}`] = v;
  };
  if (use.studio) enable(STUDIO, STUDIO_READ_TOOLS, { command: STUDIO_COMMAND, args: [] });
  if (use.blender) {
    enable(BLENDER, [...BLENDER_FREE, BLENDER_RUN], {
      command: BLENDER_COMMAND, args: [], env: { BLENDER_PATH: BLENDER_APP }, tool_timeout_sec: 180,
    });
  }
  if (use.audio) {
    if (!config.mcp_servers?.[ELEVEN]) throw new Error(`ElevenLabs (${ELEVEN}) belum ada di config Codex.`);
    enable(ELEVEN, [...ELEVEN_FREE, ...ELEVEN_PAID]);
  }
  return out;
}

/** Pastiin tool yang diminta beneran nyambung. Balikin daftar masalah yang bisa langsung dikerjain user. */
export async function connectionProblems(codex: CodexServer, use: Tools): Promise<string[]> {
  if (use.blender && !existsSync(BLENDER_COMMAND)) {
    return ["Server MCP Blender nggak ketemu. Pasang ekstensi Blender di Claude Desktop, atau isi BLENDER_MCP."];
  }
  const { thread } = await codex.request("thread/start", {
    cwd: WORKSPACE, sandbox: "read-only", ephemeral: true, config: await threadConfig(codex, use),
  });
  const { data } = await codex.request("mcpServerStatus/list", { threadId: thread.id });
  const missing = (name: string, tools: string[]) => {
    const found = data.find((s: Json) => s.name === name)?.tools ?? {};
    return tools.filter((t) => !(t in found));
  };
  const out: string[] = [];
  if (use.studio && missing(STUDIO, STUDIO_READ_TOOLS).length) out.push("Roblox Studio nggak nyambung. Buka Studio dan nyalain MCP-nya.");
  if (use.blender && missing(BLENDER, [BLENDER_RUN]).length) out.push("Blender nggak nyambung.");
  if (use.audio && missing(ELEVEN, [...ELEVEN_PAID, "creative_get_flow_run_status"]).length) {
    out.push(`ElevenLabs belum nyambung. Login ulang di terminal: codex mcp login ${ELEVEN}`);
  }
  return out;
}

const ROLE = `Kamu lead art director untuk game Roblox. Kamu ngobrol dengan pemilik game pakai bahasa Indonesia santai.
Programmer-nya Claude: dia yang nulis Luau dan ngubah Studio. Kamu bikin brief dan review, bukan nulis kode atau file.
Tool kamu cuma bisa baca. Jangan ngaku udah ngecek sesuatu kalau belum benar-benar kamu lihat.`;

const ARTIST_ROLE = `Kamu artist untuk game Roblox, kerja dari brief yang udah disetujui pemilik game. Tulis bahasa Indonesia santai.
Kamu bikin model 3D di Blender dan audio di ElevenLabs. Claude yang masukin hasilnya ke game, jadi jangan nulis kode game.
Bikin persis aset yang diminta brief. Setiap script Blender dan setiap generate audio minta izin pemilik game.
Kalau ditolak, jangan ulangi atau cari jalan lain. Jangan pernah generate ulang audio yang sama, karena kena biaya lagi.`;

const strings = { type: "array", items: { type: "string" } };
const object = (properties: Record<string, Json>) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

const BRIEF_SCHEMA = object({
  title: { type: "string", description: "Judul task, maksimal 6 kata" },
  summary: { type: "string", description: "Satu atau dua kalimat" },
  visual_direction: { type: "string" },
  technical_notes: { type: "string" },
  deliverables: strings,
  acceptance: { ...strings, description: "Kriteria selesai yang bisa dicek" },
  assets: { ...strings, description: "Aset yang kamu bikin sendiri, satu per item. Kosong kalau nggak perlu." },
  needs_claude: { type: "boolean", description: "True kalau ada kode atau kerjaan di Studio" },
});

const CRAFT_SCHEMA = object({
  report: { type: "string", description: "Apa yang dibuat, ukuran dan jumlah segitiga model, dan yang belum beres" },
  files: { ...strings, description: "Semua file yang kamu simpan dari Blender, path relatif dari folder project" },
  audio: {
    type: "array",
    description: "Audio yang dipilih. App yang ngunduh file-nya.",
    items: object({
      generation_id: { type: "string" },
      name: { type: "string", description: "Nama file tanpa ekstensi, misalnya pintu-buka" },
    }),
  },
});

const REVIEW_SCHEMA = object({
  verdict: { type: "string", enum: ["approve", "revise"] },
  summary: { type: "string" },
  issues: { ...strings, description: "Yang harus dibenerin Claude: kode dan Studio" },
  asset_issues: { ...strings, description: "Yang harus dibenerin di model 3D atau audio" },
});

const CHAT_ROLE = `Kamu lead art director dan asisten pribadi pemilik game Roblox. Ngobrol santai pakai bahasa Indonesia, singkat dan langsung ke inti.
Kamu satu ruang obrolan sama Claude, programmer-nya. Isi obrolan dengan Claude ikut dikasih ke kamu.
Di obrolan ini kamu cuma bisa baca. Buat ngerjain sesuatu, usulin task: app yang bikin task-nya kalau pemilik game setuju.`;

const nullable = (schema: Json) => ({ anyOf: [schema, { type: "null" }] });

const CHAT_SCHEMA = object({
  reply: { type: "string", description: "Jawaban ke pemilik game, boleh Markdown" },
  task: nullable(
    object({
      request: { type: "string", description: "Permintaan yang lengkap dan bisa dipahami tanpa baca obrolan ini" },
      useStudio: { type: "boolean", description: "Perlu baca atau ngubah Roblox Studio" },
      useBlender: { type: "boolean", description: "Perlu bikin model 3D baru" },
      useAudio: { type: "boolean", description: "Perlu bikin audio baru" },
    }),
  ),
  art_direction: nullable({ type: "string", description: "Isi baru ART_DIRECTION.md secara utuh, dalam Markdown" }),
});

interface Turn {
  threadId: string | null;
  role: string;
  tools: Tools;
  prompt: string;
  schema: Json;
  images?: string[];
  onItem?: (item: Json) => void;
}

export class CodexDirector implements Director, Chatter {
  constructor(private codex: CodexServer, private ask: Ask) {}

  async brief(task: Task, ctx: RunContext): Promise<Brief> {
    if (task.useBlender || task.useAudio) await this.requireTools(task);
    const can = [task.useBlender && "model 3D di Blender", task.useAudio && "SFX, musik, dan suara di ElevenLabs"].filter(Boolean);
    const prompt = task.note
      ? `Pemilik game minta brief-nya diubah:\n\n${task.note}\n\nTulis ulang brief lengkapnya.`
      : `Bikin brief buat permintaan ini:\n\n${task.request}\n\nArah visual game (ART_DIRECTION.md):\n\n${readArtDirection()}\n\n${task.images?.length ? "Gambar yang dilampirin itu referensi dari pemilik game.\n\n" : ""}${
          task.useStudio
            ? "Kamu boleh baca Roblox Studio buat ngerti kondisi game sekarang."
            : "Task ini nggak nyentuh Roblox Studio. Hasilnya file di folder project."
        }\n${
          can.length
            ? `Setelah brief disetujui, kamu juga yang bikin asetnya: ${can.join(" dan ")}. Isi "assets" dengan yang perlu dibuat aja.`
            : `Kamu nggak bisa bikin aset di task ini, jadi "assets" harus kosong.`
        }\nJangan nambah scope di luar permintaan.`;
    return this.turn(
      task,
      {
        threadId: task.directorThread, role: ROLE, tools: { studio: task.useStudio }, prompt, schema: BRIEF_SCHEMA,
        images: task.directorThread ? [] : task.images,
      },
      ctx,
    );
  }

  async craft(task: Task, ctx: RunContext): Promise<Craft> {
    await this.requireTools(task);
    ctx.signal.throwIfAborted();
    const dir = `assets/${task.id}`;
    const abs = `${WORKSPACE}/${dir}`;
    mkdirSync(abs, { recursive: true });
    if (task.useBlender && !existsSync(`${abs}/scene.blend`)) await emptyBlend(`${abs}/scene.blend`);

    const rules = [
      `Simpan semua file di ${abs}/ (relatif: ${dir}/).`,
      task.useBlender &&
        `Blender: pakai ${BLENDER_RUN} dengan blend_file ${abs}/scene.blend. Isi "result" dengan dict. Simpan scene-nya di akhir script dengan bpy.ops.wm.save_mainfile().
Pakai satuan meter, dengan 1 stud = 0,28 m. Kasih nama jelas ke tiap mesh dan material. Jaga model tetap low-poly, di bawah 10.000 segitiga per mesh kecuali brief minta lain.
Export mesh jadi GLB satu file. Render preview ke ${abs}/preview.png (maksimal 1000 px, dari sudut yang nunjukin bentuknya), lalu buka file itu dan nilai sendiri sebelum selesai.
Gabungin kerjaan ke sesedikit mungkin script, karena tiap script minta izin.`,
      task.useAudio &&
        `ElevenLabs: SFX pakai creative_generate_in_flow (node_type sfx), musik pakai node_type music, dialog pakai creative_generate_speech.
Tulis prompt suara dalam bahasa Inggris, dan jelasin bunyinya, bukan gambarnya. Cek creative_get_flow_run_status sampai selesai.
Isi "audio" dengan generation_id yang dipilih, satu per aset. Jangan tulis link.`,
    ].filter(Boolean);
    const job = task.assetNote
      ? `Aset yang udah dibuat perlu direvisi:\n\n${task.assetNote}`
      : task.artistThread
        ? `Kerjaan ini sempat kepotong. Cek dulu apa yang udah jadi di percakapan ini dan di folder, lalu lanjutin sisanya.
Audio yang udah di-generate jangan di-generate lagi: panggil creative_get_flow_run_status buat ngambil hasilnya.`
        : "Bikin semua aset di brief sekarang.";
    const prompt = `Brief:\n\n${agreedBrief(task)}\n\nArah visual game:\n\n${readArtDirection()}\n\n${job}\n\n${rules.join("\n\n")}`;

    const links = new Map<string, string[]>();
    const out = await this.turn<{ report: string; files: string[]; audio: { generation_id: string; name: string }[] }>(
      task,
      {
        threadId: task.artistThread,
        role: ARTIST_ROLE,
        tools: { blender: task.useBlender, audio: task.useAudio },
        prompt,
        schema: CRAFT_SCHEMA,
        images: task.artistThread ? [] : task.images,
        onItem: (item) => {
          if (item.type === "mcpToolCall" && item.server === ELEVEN) collectAudio(item.result, links);
        },
      },
      ctx,
    );

    const files = new Set(task.craft?.files.filter((f) => existsSync(`${WORKSPACE}/${f}`)));
    const fresh: string[] = [];
    for (const f of out.files) {
      const rel = f.startsWith(`${WORKSPACE}/`) ? f.slice(WORKSPACE.length + 1) : f;
      const path = `${WORKSPACE}/${rel}`;
      if (!insideWorkspace(path) || !existsSync(path)) throw new Error(`ChatGPT bilang udah bikin ${f}, tapi file-nya nggak ada.`);
      fresh.push(rel);
    }
    for (const a of out.audio) {
      const urls = links.get(a.generation_id);
      if (!urls) throw new Error(`Audio "${a.name}" nggak ada di hasil ElevenLabs.`);
      const rel = `${dir}/${slug(a.name)}.mp3`;
      await downloadAudio(urls, `${WORKSPACE}/${rel}`, ctx.signal);
      fresh.push(rel);
    }
    const shown = new Set<string>();
    for (const f of fresh) {
      files.add(f);
      // Preview sering disimpan dua kali dengan nama beda. Tampilin sekali aja.
      const hash = createHash("sha256").update(readFileSync(`${WORKSPACE}/${f}`)).digest("hex");
      if (shown.has(hash)) continue;
      shown.add(hash);
      const media = snapshotMedia(`${WORKSPACE}/${f}`);
      if (media) ctx.log(media.kind, media.name);
    }
    if (!files.size) throw new Error(`ChatGPT selesai tanpa bikin aset. Laporannya:\n${out.report}`);
    return { report: out.report, files: [...files] };
  }

  review(task: Task, ctx: RunContext): Promise<Review> {
    const work = task.report ? `Laporan Claude (ini klaim, bukan bukti):\n\n${task.report}` : "Task ini nggak pakai Claude, cuma aset.";
    const assets = task.craft ? `\n\nAset yang kamu bikin:\n\n${task.craft.files.map((f) => `- ${f}`).join("\n")}\n\n${task.craft.report}` : "";
    const prompt = `Kerjaannya udah selesai. Permintaan awal pemilik game:

${task.request}

Brief yang disetujui pemilik game:

${agreedBrief(task)}

${work}${assets}

Cek hasil aslinya: baca file-nya di folder project${task.craft ? ", buka gambar preview-nya" : ""}${task.useStudio ? ", dan lihat kondisi serta screenshot di Studio" : ""}.
Folder tasks/ isinya catatan otomatis dari app, bukan hasil kerja Claude.
Audio nggak bisa kamu dengar, jadi bilang itu perlu didengar pemilik game.
Nilai cuma berdasarkan brief. Pilih "revise" kalau ada kriteria yang nggak kepenuhi, "approve" kalau semuanya oke.
Masalah kode dan Studio taruh di issues. Masalah model atau audio taruh di asset_issues. Dua-duanya kosong kalau approve.
Nilai juga apakah hasilnya beneran ngasih efek yang diminta di permintaan awal, bukan cuma cocok di atas kertas.
Selera kecil di luar brief taruh di summary.`;
    return this.turn(task, { threadId: task.directorThread, role: ROLE, tools: { studio: task.useStudio }, prompt, schema: REVIEW_SCHEMA }, ctx);
  }

  async chat(input: ChatInput, ctx: RunContext): Promise<ChatAnswer> {
    const prompt = `${input.context ? `${input.context}\n\n---\n\n` : ""}Arah visual game sekarang (ART_DIRECTION.md):

${readArtDirection()}

---

Pesan pemilik game:

${input.text}

Isi "task" cuma kalau dia jelas mau sesuatu dikerjain. Isi "art_direction" cuma kalau dia minta arah visualnya disusun atau diubah. Selain itu null.`;
    const out = await this.turn<{ reply: string; task: ChatAnswer["proposal"]; art_direction: string | null }>(
      null,
      { threadId: input.session, role: CHAT_ROLE, tools: { studio: true }, prompt, schema: CHAT_SCHEMA, images: input.images },
      ctx,
    );
    return { text: out.reply, proposal: out.task, artDirection: out.art_direction };
  }

  private async requireTools(task: Task) {
    const problems = await connectionProblems(this.codex, { blender: task.useBlender, audio: task.useAudio });
    if (problems.length) throw new Error(problems.join("\n"));
  }

  /** `task` null buat obrolan: di situ nggak ada yang bisa dimintain izin. */
  private async turn<T>(task: Task | null, t: Turn, ctx: RunContext): Promise<T> {
    const settings = {
      cwd: WORKSPACE,
      sandbox: "read-only",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      developerInstructions: t.role,
      model: process.env.CODEX_MODEL ?? null,
      config: await threadConfig(this.codex, t.tools),
    };
    const { thread } = t.threadId
      ? await this.codex.request("thread/resume", { ...settings, threadId: t.threadId })
      : await this.codex.request("thread/start", settings);
    const threadId: string = thread.id;
    ctx.remember(threadId);
    ctx.signal.throwIfAborted();

    const input = [
      { type: "text", text: t.prompt, text_elements: [] },
      ...(t.images ?? []).map((name) => ({ type: "localImage", path: imagePath(name) })),
    ];

    return new Promise<T>((resolve, reject) => {
      let turnId: string | null = null;
      let final = "";
      /** Panggilan tool yang lagi jalan, buat nyocokin permintaan izin ke nama tool-nya. */
      const calls = new Map<string, Json>();

      const interrupt = () => {
        if (turnId) this.codex.request("turn/interrupt", { threadId, turnId }).catch(() => {});
        finish(() => reject(new DOMException("Dihentiin", "AbortError")));
      };
      const gate = async (server: string, meta: Json) => {
        const args = meta.tool_params ?? {};
        const call = [...calls.values()].find((c) => c.server === server && isDeepStrictEqual(c.arguments ?? {}, args));
        if (!call) return false;
        const verdict = judge(server, call.tool, args);
        if (verdict !== "ask" || !task) return verdict === "allow";
        const paid = server === ELEVEN;
        const note = paid ? await this.price(threadId, call.tool, args) : undefined;
        return (await this.ask(task, "chatgpt", { tool: call.tool, input: args, note, onceOnly: paid }, ctx.signal)).ok;
      };
      const cleanups = [
        this.codex.setGate(threadId, gate),
        this.codex.onExit((e) => finish(() => reject(e))),
        this.codex.onNotification((method, p) => {
          if (p?.threadId !== threadId) return;
          if (method === "item/started") {
            if (p.item.type === "mcpToolCall") calls.set(p.item.id, p.item);
            logStart(p.item, ctx);
          }
          if (method === "item/completed") {
            calls.delete(p.item.id);
            if (p.item.type === "agentMessage") {
              // Pesan terakhir adalah JSON hasil; yang sebelumnya obrolan progres.
              if (final) ctx.log("message", final);
              final = p.item.text;
            }
            logResult(p.item, ctx);
            t.onItem?.(p.item);
          }
          if (method === "turn/completed") {
            if (p.turn.status !== "completed") {
              const e = p.turn.error;
              return finish(() => reject(new Error(e?.message ?? `Turn ChatGPT berakhir: ${p.turn.status}`)));
            }
            finish(() => {
              try {
                resolve(JSON.parse(final));
              } catch {
                reject(new Error(`Jawaban ChatGPT bukan format yang diminta:\n${final.slice(0, 500)}`));
              }
            });
          }
        }),
      ];
      const finish = (settle: () => void) => {
        cleanups.forEach((fn) => fn());
        ctx.signal.removeEventListener("abort", interrupt);
        settle();
      };
      ctx.signal.addEventListener("abort", interrupt);
      this.codex
        .request("turn/start", { threadId, input, outputSchema: t.schema })
        .then(
          ({ turn }) => {
            turnId = turn.id;
            if (ctx.signal.aborted) this.codex.request("turn/interrupt", { threadId, turnId }).catch(() => {});
          },
          (e) => finish(() => reject(e)),
        );
    });
  }

  /** Tanya harga ke ElevenLabs tanpa generate, buat ditampilin di layar izin. */
  private async price(threadId: string, tool: string, input: Record<string, unknown>): Promise<string> {
    const unknown = "Perkiraan biaya nggak kebaca. Generate ini tetap makan kredit ElevenLabs.";
    try {
      const call = this.codex.request("mcpServer/tool/call", {
        threadId, server: ELEVEN, tool, arguments: { ...input, estimate_only: true },
      });
      const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 20_000).unref());
      const res = await Promise.race([call, late]);
      if (res.isError) return unknown;
      const text = res.content?.find((c: Json) => c.type === "text")?.text;
      return text ? `Perkiraan dari ElevenLabs: ${text.slice(0, 600)}` : unknown;
    } catch {
      return unknown;
    }
  }
}

/** Scene kosong punya task ini sendiri, dibikin tanpa nyentuh Blender yang lagi kebuka. */
async function emptyBlend(path: string) {
  const code = `import bpy\nbpy.ops.wm.read_factory_settings(use_empty=True)\nbpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(path)})`;
  await promisify(execFile)(BLENDER_APP, ["--background", "--factory-startup", "--python-expr", code], { timeout: 60_000 });
  if (!existsSync(path)) throw new Error("Blender nggak bisa bikin scene kosong.");
}

export const slug = (s: string) => s.toLowerCase().replace(/\.(mp3|wav|ogg)$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "audio";

function logStart(item: Json, { log }: RunContext) {
  if (item.type === "mcpToolCall") log("tool", `${item.tool} ${short(item.arguments)}`);
  if (item.type === "commandExecution") log("tool", item.command.slice(0, 300));
  if (item.type === "webSearch") log("tool", `Cari web: ${item.query ?? ""}`);
}

function logResult(item: Json, { log }: RunContext) {
  if (item.type !== "mcpToolCall") return;
  if (item.error) log("tool", `${item.tool} gagal: ${item.error.message}`);
  for (const c of item.result?.content ?? []) {
    const name = c?.type === "image" && saveImage(c.data, c.mimeType);
    if (name) log("image", name);
  }
}

const short = (args: Json) => {
  const s = JSON.stringify(args ?? {});
  return s === "{}" ? "" : s.slice(0, 200);
};
