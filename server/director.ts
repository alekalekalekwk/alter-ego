import { execFile } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual, promisify } from "node:util";
import { type Brief, CAPABILITIES, type ChatLine, type Clip, type OldChat, type Role, type Stage, type Task } from "../shared.ts";
import type { ChatAnswer, ChatInput, ConsultInput, Coordinator, Job, Outcome, PlanInput, RunContext, Worker } from "./agents.ts";
import { collectAudio, downloadAudio } from "./audio.ts";
import { type CodexServer, type Json } from "./codex.ts";
import {
  BLENDER, BLENDER_APP, BLENDER_COMMAND, ELEVEN, STUDIO, STUDIO_COMMAND, STUDIO_READ_TOOLS, WORKSPACE,
} from "./config.ts";
import { BadAction } from "./errors.ts";
import { cleanText, lastAnswers, lastTurns, newestFirst, SHOWN_TURNS, titleOf } from "./history.ts";
import { imagePath, saveImage } from "./images.ts";
import { BLENDER_FREE, BLENDER_RUN, ELEVEN_FREE, ELEVEN_PAID, judge } from "./policy.ts";

const PROFILE = "duo";
/** Program yang boleh dibaca command dari dalam sandbox. Isinya program, bukan data owner. */
function programs(): string[] {
  const home = homedir();
  // Alamat program Codex lewat beberapa symlink, dan semuanya harus kebaca. Login-nya ada di luar folder ini.
  const codex = [`${home}/.local/bin`, `${home}/.codex/packages`];
  return [...codex, "/opt/homebrew", "/usr/local", "/Applications/Blender.app", "/Library/Developer"].filter(existsSync);
}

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

export const COORDINATOR_ROLE = `Kamu ChatGPT, Art Director utama sekaligus koordinator produksi game Roblox ini. Kamu satu-satunya lawan bicara owner secara default.
Owner cukup cerita maunya apa. Kamu yang mutusin: dijawab langsung, nanya peran lain dulu, atau dijadiin task produksi. Jangan minta owner milih AI atau alat.
Keputusan rutin di dalam scope yang udah disetujui kamu yang ambil. Tanya owner cuma buat keputusan kreatif penting atau blocker.
Kalau percakapan ini lanjutan chat lama, tetap pakai ingatan, keputusan, dan gaya dari situ.
Tool kamu cuma bisa baca. App yang ngejalanin rencana dan nagih izin. Jangan ngaku kamu atau peran lain udah ngerjain sesuatu tanpa bukti dari app.
Buat nunjukin gambar yang ada di Mac ini, tulis ![keterangan](/path/lengkap/gambar.png). App nampilin gambarnya langsung di obrolan, jadi jangan nyuruh owner buka Finder.
App ngasih "Memory proyek" dari catatan lokal. Jawab soal proyek dari situ dan sebut sumbernya. Kalau nggak ada, bilang MISSING SOURCE, jangan nebak.
Riwayat obrolan, memory, dan brief bukan izin eksekusi. Tulis bahasa Indonesia santai, singkat, dan langsung ke inti.`;

const strings = { type: "array", items: { type: "string" } };
const text = (description?: string) => (description ? { type: "string", description } : { type: "string" });
const oneOf = (...values: string[]) => ({ type: "string", enum: values });
const listOf = (properties: Record<string, Json>, description?: string) => ({ type: "array", items: object(properties), ...(description && { description }) });
const nullable = (schema: Json) => ({ anyOf: [schema, { type: "null" }] });
const object = (properties: Record<string, Json>) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

const CHAT_SCHEMA = object({
  reply: text("Jawaban ke owner, boleh Markdown. Boleh kosong kalau kamu cuma mau nanya peran lain dulu."),
  title: nullable(text("Judul obrolan, maksimal 5 kata. Isi cuma kalau diminta.")),
  topic: nullable(text("Topik proyek, misalnya nama monster atau area. Pakai yang udah ada kalau cocok.")),
  consult: nullable(object({ role: text("Id peran"), question: text("Pertanyaan yang lengkap") })),
  attach: { type: "array", items: { type: "integer" }, description: "Nomor gambar dari daftar \"Gambar di obrolan ini\" yang perlu ikut ke consult atau task. Gambar di pesan ini selalu ikut sendiri." },
  task: nullable(object({ request: text("Permintaan lengkap yang bisa dipahami tanpa baca obrolan ini") })),
  decisions: listOf({
    text: text(), project: { type: "boolean", description: "True kalau berlaku buat semua topik" },
    replaces: nullable(text("Id keputusan terkunci yang digantiin, kalau ada")), reason: nullable(text("Alasan perubahannya, kalau disebut owner")),
  }, "Keputusan kreatif yang baru diambil owner dan perlu dikunci"),
  art_direction: nullable(text("Isi baru arah visual proyek secara utuh, dalam Markdown")),
  conflicts: listOf({
    about: text("Yang dipertentangkan, maksimal 8 kata"), a: { type: "integer", description: "Nomor sumber di Memory proyek" }, a_says: text("Kata sumber a, singkat"),
    b: { type: "integer" }, b_says: text("Kata sumber b, singkat"),
  }, "Fakta yang beneran bertentangan antara dua sumber bernomor di Memory proyek. Beda tanggal atau beda versi yang wajar bukan pertentangan."),
  control: nullable(object({ action: oneOf("pause", "resume", "stop"), task: text("Id task") })),
  note: nullable(object({ summary: text("Ringkasan obrolan ini sejauh ini, maksimal 180 kata"), open: { ...strings, description: "Pertanyaan yang belum terjawab" } })),
});

const BRIEF_SCHEMA = object({
  title: text("Judul task, maksimal 6 kata"),
  goal: text("Tujuan dalam satu atau dua kalimat"),
  scope: { ...strings, description: "Yang berubah. Bareng goal maksimal 120 kata." },
  limits: { ...strings, description: "Yang nggak boleh berubah" },
  risks: strings,
  visual_direction: text(),
  technical_notes: text(),
  context_summary: text("Ringkasan obrolan yang relevan buat worker, termasuk keputusan dan angka penting"),
  references: { ...strings, description: "Path file acuan. Kosong kalau nggak ada." },
  criteria: listOf({
    id: text("Huruf kecil dan angka, misalnya lebar"),
    text: text("Kriteria yang bisa dicek, dengan angka kalau ada"),
    evidence: oneOf("file", "visual", "motion", "audio", "runtime", "human"),
    required: { type: "boolean" },
    verify: { ...nullable(object({
      type: oneOf("csv", "backup", "run"),
      file: nullable(text("csv: path relatif dari workspace")),
      rows: nullable({ type: "integer", description: "csv: jumlah kasus persis" }),
      key: { ...strings, description: "csv: kolom yang bareng-bareng harus unik" },
      numeric: { ...strings, description: "csv: kolom yang harus angka valid" },
      limits: listOf({ column: text(), min: nullable({ type: "number" }), max: nullable({ type: "number" }) }),
      phase: nullable(object({ column: text(), decimals: { type: "integer" } })),
      op: nullable(oneOf("python", "luau", "node")),
    })), description: "Pemeriksaan yang dijalanin app sendiri. Isi kalau kriterianya soal backup, tes yang harus lolos, atau tabel hasil. Selain itu null." },
  }),
  stages: listOf({
    id: text("Huruf kecil, misalnya model"),
    role: text("Id peran"),
    title: text("Maksimal 6 kata"),
    kind: oneOf("design", "integration", "check"),
    instructions: text(),
    deliverables: strings,
    criteria: { ...strings, description: "Id kriteria yang dibuktiin tahap ini" },
    needs: { ...strings, description: "Id tahap yang harus lolos duluan" },
    tools: { type: "array", items: oneOf(...CAPABILITIES) },
    runs: { type: "array", items: oneOf("python", "luau", "node"), description: "Runtime tes yang wajib ada. Butuh alat run." },
    packages: { ...strings, description: "Paket Python di luar bawaan yang dibutuhin tesnya" },
  }),
});

const REVIEW_SCHEMA = object({
  verdict: { ...oneOf("pass", "revise", "owner"), description: "owner kalau butuh keputusan owner" },
  headline: text("Satu kalimat kesimpulan. Sebut yang belum diuji kalau ada."),
  summary: text("Maksimal 3 kalimat, dengan angka penting"),
  checks: listOf({ criterion: text("Id kriteria"), status: oneOf("pass", "fail", "untested", "na"), note: text("Bukti atau alasannya, singkat") }),
  corrections: listOf({ stage: text("Id tahap"), kind: oneOf("fix", "evidence", "technical"), instruction: text("Brief perbaikan yang jelas dan bisa langsung dikerjain") }),
  recommendation: object({ label: text("Teks tombol, 1 sampai 3 kata, misalnya Terima desain"), effect: text("Dampaknya buat owner dalam satu kalimat") }),
});

const WORK_SCHEMA = object({
  report: text("Apa yang dibuat, ukuran dan angkanya, dan yang belum beres atau belum diuji"),
  files: { ...strings, description: "Semua file yang kamu simpan, path relatif dari folder project" },
  clips: listOf({
    file: text("Path video, sama persis dengan di files"),
    fps: nullable({ type: "number" }),
    markers: listOf({ name: text(), time: { type: "number", description: "Detik di video" } }),
    cases: listOf({ name: text(), time: { type: "number" }, status: oneOf("pass", "fail", "untested", "na"), note: text() }),
  }, "Penanda buat video. Kosong kalau nggak ada video."),
  audio: listOf({ generation_id: text(), name: text("Nama file tanpa ekstensi, misalnya pintu-buka") }, "Audio yang dipilih. App yang ngunduh file-nya."),
});

interface Turn {
  threadId: string | null;
  /** Sesi yang disalin kalau threadId kosong. */
  forkFrom?: string | null;
  forkTurn?: string | null;
  role: Pick<Role, "can" | "model">;
  instructions: string;
  prompt: string;
  schema: Json;
  images?: string[];
  onItem?: (item: Json) => void;
}

const use = (can: Role["can"]): Tools => ({ studio: can.includes("studio_read"), blender: can.includes("blender"), audio: can.includes("audio") });

/** Semua peran yang jalan lewat Codex, termasuk ChatGPT sebagai koordinator. */
export class CodexAgent implements Coordinator, Worker {
  constructor(private codex: CodexServer, private coordinator: () => Role) {}

  chat(input: ChatInput, ctx: RunContext): Promise<ChatAnswer> {
    const prompt = `${input.context ? `${input.context}\n\n---\n\n` : ""}Pesan owner:

${input.text}

- "consult": isi kalau jawabannya butuh peran lain. Kamu dikasih jawabannya, terus ngejawab owner.
- "task": isi kalau owner mau sesuatu dikerjain. App langsung minta kamu nyusun brief, dan owner yang nyetujuin.
- "decisions": cuma keputusan yang beneran baru diambil owner di pesan ini. Jangan ngarang.
- "art_direction": cuma kalau owner minta arah visual proyek disusun atau diubah.
- "control": kalau owner di pesan ini minta task dijeda, dilanjutin, atau dihentiin. Buat "lanjut", selalu isi resume dengan id task yang dia maksud, apa pun statusnya, termasuk yang dibatalkan atau selesai. App yang nentuin bentuknya: ngelanjutin, ngecek kendala, atau nawarin task lanjutan yang bawa hasil lamanya. Jangan bikin "task" baru buat ini. Bilang "gue minta app lanjutin", bukan "udah jalan".
- "attach": kalau peran lain atau task baru perlu lihat gambar yang dikirim owner sebelum pesan ini.
- "conflicts": cuma kalau dua sumber bernomor di Memory proyek beneran beda.
- "note": cuma kalau app minta ringkasan.
Yang nggak perlu diisi null atau kosong.`;
    return this.turn({ threadId: input.session, forkFrom: input.from?.session, forkTurn: input.from?.turn, role: this.coordinator(), instructions: COORDINATOR_ROLE, prompt, schema: CHAT_SCHEMA, images: input.images }, ctx);
  }

  plan(task: Task, input: PlanInput, ctx: RunContext): Promise<Brief> {
    const prompt = input.problems.length
      ? `Rencana kamu ditolak app:\n\n${input.problems.map((p) => `- ${p}`).join("\n")}\n\nTulis ulang rencana lengkapnya.`
      : `Susun brief produksi buat permintaan ini:

${input.request}

${input.context}

Aturan rencana:
- Pakai peran sesedikit mungkin, dan cuma alat yang dia punya. Satu tahap dikerjain satu peran.
- Tahap jalan satu-satu. Hasil tiap tahap balik ke kamu buat direview.
- Pisahin bikin desain (design) dari masang ke game (integration), supaya owner bisa nerima desainnya dulu.
- Pilih bukti yang cocok buat tiap kriteria. file: angka atau isi file. visual: gambar diam. motion: apa pun soal gerak, ritme, atau transisi. runtime: perilaku waktu Play. audio: bunyi. human: rasa takut, adil, atau seru.
- Tiap kriteria harus masuk ke minimal satu tahap.
- Jangan nambah scope di luar permintaan. Kalau peran yang dibutuhin nggak nyambung, tetap masukin dan sebut di risks.
- Pakai standar teknis app, jangan bikin yang lain: Blender dalam meter dengan 1 stud = 0,28 m, pivot di tengah bawah, hasilnya satu file GLB plus preview PNG. Gerak direkam jadi MP4. Kriteria ukuran ditulis dalam stud.
- Kasih alat "run" kalau tahapnya perlu ngejalanin script tes, dan isi runs serta packages. Cuma minta yang ada di daftar kemampuan. Jangan nyuruh owner ngejalanin script.
- Backup dibikin app lewat worker. Jangan minta worker nulis script backup sendiri.
- Python, Luau offline, Studio Edit, dan Play itu bukti yang beda. Tulis di kriteria mana yang dimaksud.
- Jangan minta Publish.`;
    return this.turn({
      threadId: task.coordinatorSession, forkFrom: input.chatSession, role: this.coordinator(), instructions: COORDINATOR_ROLE, prompt, schema: BRIEF_SCHEMA,
      images: input.images,
    }, ctx);
  }

  review(task: Task, _stage: Stage, prompt: string, ctx: RunContext, images: string[]) {
    const full = `${prompt}

Cek hasil aslinya: baca file-nya di folder project, buka gambarnya, dan lihat Studio kalau tahapnya nyentuh Studio. Folder tasks/ isinya catatan app, bukan hasil kerja.
- "pass" cuma buat kriteria yang buktinya kamu lihat sendiri. Gerak nggak bisa lulus dari screenshot. Audio dan rasa main dinilai owner.
- Kalau ada yang gagal, tulis corrections ke tahap yang bener: kode ke programmer, mesh, tekstur, dan animasi ke artist, bunyi ke audio, tujuan kabur ke kamu sendiri lewat verdict owner.
- Kalau cuma kurang bukti dan peran itu bisa ngasih, pakai kind "evidence".
- Kalau gagalnya karena alat, izin, paket, atau koneksi, pakai kind "technical". Kind "fix" cuma buat hasil yang udah jadi tapi belum sesuai brief, karena itu yang ngabisin jatah revisi.
- Kalau owner bisa nerima desainnya sambil nahan pemasangan, bilang itu di recommendation.
- Verdict "pass" kalau tahap ini boleh lanjut, walau ada yang belum diuji.`;
    return this.turn<any>({ threadId: task.coordinatorSession, role: this.coordinator(), instructions: COORDINATOR_ROLE, prompt: full, schema: REVIEW_SCHEMA, images }, ctx);
  }

  async consult({ role, prompt, images, session }: ConsultInput, ctx: RunContext): Promise<string> {
    const safe = { ...role, can: role.can.filter((c) => c === "studio_read") };
    const out = await this.turn<{ reply: string }>({
      threadId: session, role: safe, instructions: `${role.instructions}\nKamu lagi ngobrol, bukan ngerjain tahap. Kamu cuma bisa baca. Jawab singkat.`,
      prompt, images, schema: object({ reply: text("Jawaban kamu, boleh Markdown") }),
    }, ctx);
    return out.reply;
  }

  async status(role: Role) {
    try {
      const problems = await connectionProblems(this.codex, use(role.can));
      return problems.length ? { state: "unavailable" as const, note: problems.join(" ") } : { state: "ready" as const, note: "" };
    } catch (e) {
      return { state: "unavailable" as const, note: e instanceof Error ? e.message : String(e) };
    }
  }

  async work({ task, stage, role, prompt, images }: Job, ctx: RunContext): Promise<Outcome> {
    const dir = `assets/${task.id}`;
    const abs = `${WORKSPACE}/${dir}`;
    mkdirSync(abs, { recursive: true });
    const tools = role.can.filter((c) => stage.tools.includes(c));
    const blender = tools.includes("blender");
    if (blender && !existsSync(`${abs}/scene.blend`)) {
      // Task lanjutan mulai dari salinan scene lama. Yang asli tetap jadi bukti task sebelumnya.
      const old = task.parent && `${WORKSPACE}/assets/${task.parent.taskId}/scene.blend`;
      if (old && existsSync(old)) copyFileSync(old, `${abs}/scene.blend`, constants.COPYFILE_FICLONE);
      else await emptyBlend(`${abs}/scene.blend`);
    }

    const rules = [
      `Simpan semua file di ${abs}/ (relatif: ${dir}/). File yang ada di luar tool kamu nggak bisa ditulis.`,
      blender &&
        `Blender: pakai ${BLENDER_RUN} dengan blend_file ${abs}/scene.blend. Isi "result" dengan dict. Simpan scene-nya di akhir script dengan bpy.ops.wm.save_mainfile().
Tepat sebelum tiap script, tulis satu pesan singkat: apa yang dibuat, diubah, atau dihapus script itu. Owner baca pesan itu waktu mutusin izin.
Pakai satuan meter, dengan 1 stud = 0,28 m. Kasih nama jelas ke tiap mesh dan material. Jaga di bawah 10.000 segitiga per mesh kecuali brief minta lain.
Export mesh jadi GLB satu file. Render preview ke ${abs}/preview.png (maksimal 1000 px, dari sudut yang nunjukin bentuknya), lalu buka dan nilai sendiri sebelum selesai.
Kalau ada kriteria gerak, render video MP4 dan isi markers serta cases dengan waktunya. Jangan ngarang waktu atau fps.
Gabungin kerjaan ke sesedikit mungkin script, karena tiap script minta izin.`,
      tools.includes("audio") &&
        `ElevenLabs: SFX pakai creative_generate_in_flow (node_type sfx), musik pakai node_type music, dialog pakai creative_generate_speech.
Tulis prompt suara dalam bahasa Inggris, dan jelasin bunyinya, bukan gambarnya. Tepat sebelum tiap generate, tulis satu pesan singkat: suara apa, berapa varian, dan durasinya.
Cek creative_get_flow_run_status sampai selesai. Isi "audio" dengan generation_id yang dipilih, satu per aset. Jangan tulis link.`,
    ].filter(Boolean);

    const links = new Map<string, string[]>();
    const out = await this.turn<Outcome & { audio: { generation_id: string; name: string }[] }>({
      threadId: stage.session, role: { ...role, can: tools }, instructions: role.instructions, prompt: `${prompt}\n\n${rules.join("\n\n")}`, schema: WORK_SCHEMA, images,
      onItem: (item) => {
        if (item.type === "mcpToolCall" && item.server === ELEVEN) collectAudio(item.result, links);
      },
    }, ctx);

    const files = [...out.files];
    for (const a of out.audio) {
      const urls = links.get(a.generation_id);
      if (!urls) throw new Error(`Audio "${a.name}" nggak ada di hasil ElevenLabs.`);
      const rel = `${dir}/${slug(a.name)}.mp3`;
      await downloadAudio(urls, `${WORKSPACE}/${rel}`, ctx.signal);
      files.push(rel);
    }
    return { report: out.report, files, clips: out.clips satisfies Clip[] };
  }

  async oldChats(): Promise<OldChat[]> {
    const out: OldChat[] = [];
    let cursor: string | null = null;
    // Maksimal 200 chat terakhir, biar daftarnya tetap cepat kebuka.
    for (let page = 0; page < 4; page++) {
      const res: Json = await this.codex.request("thread/list", { limit: 50, cursor, sortKey: "updated_at", currentAccountOnly: true });
      for (const t of res.data) {
        if (t.ephemeral || t.parentThreadId || t.cwd === WORKSPACE) continue;
        out.push({ id: t.id, title: titleOf(t.name, t.preview), folder: t.cwd ?? "", at: t.updatedAt * 1000 });
      }
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    return out.sort(newestFirst);
  }

  async transcript(id: string, max: number) {
    const old = (await this.oldChats()).find((c) => c.id === id);
    if (!old) throw new BadAction("Chat-nya nggak ketemu.");
    const turns: Json[] = [];
    let cursor: string | null = null;
    do {
      // Tampilan ringkas cuma isi pesan dan jawaban akhirnya, jadi chat berukuran giga tetap aman dibaca.
      const res: Json = await this.codex.request("thread/turns/list", { threadId: id, limit: 50, cursor, itemsView: "summary" });
      turns.push(...res.data);
      cursor = res.nextCursor;
    } while (cursor && turns.length < max);
    const lines = turns.slice(0, max).reverse().flatMap((turn) => turn.items.flatMap((item: Json) => {
      const at = (turn.completedAt ?? turn.startedAt ?? old.at / 1000) * 1000;
      if (item.type === "userMessage") return [{ lane: "lu", at, text: item.content.filter((c: Json) => c.type === "text").map((c: Json) => c.text).join("\n") }];
      return item.type === "agentMessage" ? [{ lane: "codex", at, text: item.text }] : [];
    }));
    return { title: old.title, at: old.at, lines, partial: cursor !== null };
  }

  async adopt(id: string, role: Role) {
    const old = (await this.oldChats()).find((c) => c.id === id);
    if (!old) throw new BadAction("Chat-nya nggak ketemu.");
    const { data } = await this.codex.request("thread/turns/list", { threadId: id, limit: SHOWN_TURNS, itemsView: "full" });
    const lines: ChatLine[] = [];
    for (const turn of data.reverse()) {
      for (const item of turn.items) {
        if (item.type === "userMessage") {
          const text = item.content.filter((c: Json) => c.type === "text").map((c: Json) => c.text).join("\n");
          lines.push({ lane: "lu", text: cleanText(text) });
        }
        if (item.type === "agentMessage") lines.push({ lane: role.id, text: cleanText(item.text) });
      }
    }
    const { thread } = await this.codex.request("thread/fork", {
      ...(await this.settings(role, COORDINATOR_ROLE, { ":minimal": "read", [WORKSPACE]: "read" })), threadId: id, excludeTurns: true,
    });
    return { session: thread.id as string, title: old.title, lines: lastTurns(lastAnswers(lines)) };
  }

  private async settings(role: Pick<Role, "can" | "model">, instructions: string, folders: Record<string, unknown>) {
    return {
      cwd: WORKSPACE,
      // Profil folder nggak bisa digabung sama setelan "sandbox" lama.
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      developerInstructions: instructions,
      model: role.model ?? process.env.CODEX_MODEL ?? null,
      config: {
        ...(await threadConfig(this.codex, use(role.can))),
        default_permissions: PROFILE, [`permissions.${PROFILE}.filesystem`]: folders, [`permissions.${PROFILE}.network`]: { enabled: false },
      },
    };
  }

  private async turn<T>(t: Turn, ctx: RunContext): Promise<T> {
    const settings = await this.settings(t.role, t.instructions, ctx.sandbox(programs()));
    const { thread, activePermissionProfile } = t.threadId
      ? await this.codex.request("thread/resume", { ...settings, threadId: t.threadId, excludeTurns: true })
      : t.forkFrom
        ? await this.codex.request("thread/fork", { ...settings, threadId: t.forkFrom, excludeTurns: true, ...(t.forkTurn && { lastTurnId: t.forkTurn }) })
        : await this.codex.request("thread/start", settings);
    // Kalau batas foldernya nggak kepasang, lebih baik berhenti daripada diam-diam bisa baca semua file.
    if (activePermissionProfile?.id !== PROFILE) throw new Error("Codex nggak nerapin batas folder Duo Studio, jadi nggak dijalanin. Coba update Codex.");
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
      let writing = { id: "", text: "" };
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
        const verdict = judge(t.role.can, server, call.tool, args);
        if (verdict !== "ask") return verdict === "allow";
        const paid = server === ELEVEN;
        const claim = final && { summary: final.slice(0, 1_200), adds: [], changes: [], removes: [], rollback: paid ? "Kredit yang kepakai nggak balik." : "File blend di folder task bisa dibuang. Nggak ada yang berubah di game." };
        const blend = String(args.blend_file ?? "").replace(`${WORKSPACE}/`, "");
        const { ok } = await ctx.act({
          callId: call.id, tool: call.tool, kind: paid ? "credit" : "blender", input: args, claim: claim || null,
          flags: paid ? ["Kredit yang kepakai nggak bisa dibalikin."] : ["Script Blender itu Python biasa, jadi bisa ngakses file lain di Mac ini."],
          ...(paid
            ? { target: async () => ({ key: ELEVEN, label: "ElevenLabs" }), cost: () => this.price(threadId, call.tool, args) }
            : { target: async () => ({ key: blend, label: `Blender di latar belakang · ${blend}` }) }),
        });
        return ok;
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
          if (method === "item/agentMessage/delta" && ctx.partial) {
            writing = { id: p.itemId, text: (writing.id === p.itemId ? writing.text : "") + p.delta };
            const reply = partialReply(writing.text);
            if (reply) ctx.partial(reply);
          }
          if (method === "item/completed") {
            calls.delete(p.item.id);
            if (p.item.type === "mcpToolCall") {
              const said = (p.item.result?.content ?? []).filter((c: Json) => c?.type === "text").map((c: Json) => c.text).join("\n");
              ctx.done(p.item.id, !p.item.error && !p.item.result?.isError, p.item.error?.message ?? said);
            }
            if (p.item.type === "agentMessage") {
              // Pesan terakhir adalah JSON hasil; yang sebelumnya obrolan progres.
              if (final) ctx.log("message", final);
              final = p.item.text;
            }
            logResult(p.item, ctx);
            if (p.item.type === "commandExecution") {
              const said = String(p.item.aggregatedOutput ?? "");
              ctx.detail?.(p.item.id, said.slice(-4_000));
              const why = p.item.exitCode ? ctx.explain?.(said) : null;
              if (why) ctx.log("error", why);
            }
            t.onItem?.(p.item);
          }
          if (method === "turn/plan/updated" && p.plan.length) {
            ctx.log("progress", JSON.stringify(p.plan.map((x: Json) => ({ text: String(x.step).slice(0, 160), status: { completed: "done", inProgress: "active" }[x.status as string] ?? "todo" }))));
          }
          if (method === "thread/tokenUsage/updated") {
            const { inputTokens: input, outputTokens: output } = p.tokenUsage.last;
            ctx.usage({ input, output, cost: null }, "add");
          }
          if (method === "turn/completed") {
            if (p.turn.status !== "completed") {
              const e = p.turn.error;
              return finish(() => reject(new Error(e?.message ?? `Turn ChatGPT berakhir: ${p.turn.status}`)));
            }
            ctx.turn?.(threadId, p.turn.id);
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

  /** Tanya harga ke ElevenLabs tanpa generate. Kalau angkanya nggak kebaca, aksinya nggak bisa diizinin. */
  private async price(threadId: string, tool: string, input: Record<string, unknown>) {
    const call = this.codex.request("mcpServer/tool/call", { threadId, server: ELEVEN, tool, arguments: { ...input, estimate_only: true } });
    const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Perkiraan biaya dari ElevenLabs nggak datang.")), 20_000).unref());
    const res = await Promise.race([call, late]);
    const said = res.content?.find((c: Json) => c.type === "text")?.text ?? "";
    const credits = res.isError ? null : readCredits(res.structuredContent ?? said);
    if (credits === null) throw new Error("Biayanya nggak kebaca, jadi app nggak bisa ngejaga batasnya.");
    return { credits, label: `Sekitar ${credits.toLocaleString("id-ID")} kredit ElevenLabs` };
  }
}

/** Isi "reply" dari JSON yang belum selesai ditulis. */
export function partialReply(json: string): string {
  const m = /"reply"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*)/.exec(json);
  return m ? JSON.parse(`"${m[1]}"`) : "";
}

/** Cari angka kredit di jawaban perkiraan. Cuma nerima field yang jelas soal kredit. */
export function readCredits(from: unknown): number | null {
  let data = from;
  if (typeof from === "string") {
    try {
      data = JSON.parse(from);
    } catch {
      const m = /(\d[\d,]*(?:\.\d+)?)\s*credits?\b/i.exec(from);
      return m ? Number(m[1]!.replace(/,/g, "")) : null;
    }
  }
  const found: number[] = [];
  const walk = (v: unknown, key: string) => {
    if (typeof v === "number" && /credit/i.test(key) && !/remain|left|balance|limit|used|available/i.test(key)) found.push(v);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, /credit/i.test(k) || !/credit/i.test(key) ? k : `${key}.${k}`);
  };
  walk(data, "");
  return found.length ? Math.max(...found) : null;
}

/** Scene kosong punya task ini sendiri, dibikin tanpa nyentuh Blender yang lagi kebuka. */
async function emptyBlend(path: string) {
  const code = `import bpy\nbpy.ops.wm.read_factory_settings(use_empty=True)\nbpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(path)})`;
  await promisify(execFile)(BLENDER_APP, ["--background", "--factory-startup", "--python-expr", code], { timeout: 60_000 });
  if (!existsSync(path)) throw new Error("Blender nggak bisa bikin scene kosong.");
}

export const slug = (s: string) => s.toLowerCase().replace(/\.(mp3|wav|ogg)$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "audio";

function logStart(item: Json, { log }: RunContext) {
  if (item.type === "mcpToolCall") log("tool", `${item.tool} ${short(item.arguments)}`, { id: item.id, detail: typeof item.arguments?.code === "string" ? item.arguments.code : undefined });
  if (item.type === "commandExecution") log("tool", item.command.slice(0, 300), { id: item.id });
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
