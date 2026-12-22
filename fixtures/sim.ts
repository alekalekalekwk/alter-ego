/**
 * Duo Studio dengan AI palsu: `pnpm simulasi`. Antrean, izin, review, dan penyimpanannya kode asli,
 * tapi nggak ada AI, Studio, Blender, atau ElevenLabs yang dipanggil. Datanya di folder sementara.
 *
 * Ubah `sim.json` di folder data buat nyoba target pindah atau biaya naik waktu izin lagi kebuka.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Brief, Criterion, Role, StagePlan, Task } from "../shared.ts";
import type { Agents, ChatAnswer, Job, Outcome, RunContext, Worker } from "../server/agents.ts";

const root = process.env.DUO_SIM_DIR ?? mkdtempSync(`${tmpdir()}/duo-simulasi-`);
process.env.DUO_DATA = `${root}/data`;
process.env.DUO_WORKSPACE = `${root}/workspace`;
process.env.PORT ??= "4318";
const MONSTER = process.env.DUO_SIM_MONSTER ?? "Monster";
const PACE = Number(process.env.DUO_SIM_PACE ?? 1);
const MEDIA = `${import.meta.dirname}/media`;

const { start } = await import("../server/app.ts");
const { Roles } = await import("../server/roles.ts");
const { saveUpload } = await import("../server/images.ts");
const { DATA, WORKSPACE } = await import("../server/config.ts");

const world = () => ({ place: "Danau uji", mode: "Edit", credits: 120, ...(existsSync(`${DATA}/sim.json`) ? JSON.parse(readFileSync(`${DATA}/sim.json`, "utf8")) : {}) });
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((ok, no) => {
  const t = setTimeout(ok, ms * PACE);
  signal.addEventListener("abort", () => (clearTimeout(t), no(new Error("dihentiin"))), { once: true });
});
const crit = (id: string, evidence: Criterion["evidence"], text: string): Criterion => ({ id, evidence, text, required: true });
const stage = (id: string, role: string, title: string, tools: StagePlan["tools"], criteria: string[], more: Partial<StagePlan> = {}): StagePlan => ({
  id, role, title, tools, criteria, kind: "design", instructions: title, deliverables: [], needs: [], ...more,
});
const base = { scope: [], limits: [], risks: [], visual_direction: "", technical_notes: "", references: [] };

const BRIEFS: Record<string, (t: string) => Brief> = {
  lampu: () => ({
    ...base, title: "Tes lampu kedip", goal: "Satu lampu dermaga yang redup terang tiap 2 detik.", context_summary: "Owner mau satu lampu uji, terpisah dari map.",
    limits: ["Map dan lampu yang udah ada", "Setting Lighting"], risks: ["Kedipnya baru kebukti kalau direkam atau di-Play."],
    criteria: [crit("satu", "file", "Cuma satu folder uji yang ditambah"), crit("kepala", "visual", "Kepala lampu nyala dan kebaca dari jauh"), crit("kedip", "motion", "Redup terang tiap 2 detik")],
    stages: [stage("lampu", "claude", "Pasang lampu uji", ["studio_read", "studio_edit"], ["satu", "kepala", "kedip"], { kind: "integration" })],
  }),
  bangku: () => ({
    ...base, title: "Bangku kayu low poly", goal: "Bangku dermaga 4 stud yang siap dipakai di map.", context_summary: "Owner mau bangku sederhana dari kayu.", limits: ["Nggak dipasang ke game dulu"],
    criteria: [crit("ukuran", "file", "Panjang 4 stud, tinggi 1,5 stud"), crit("tris", "file", "Di bawah 500 segitiga"), crit("bentuk", "visual", "Kebaca sebagai bangku kayu dari depan")],
    stages: [stage("model", "astra", "Bikin model bangku", ["blender"], ["ukuran", "tris", "bentuk"])],
  }),
  suara: () => ({
    ...base, title: "Suara pintu kayu", goal: "Satu bunyi pintu kayu tua kebuka.", context_summary: "Buat gudang di dermaga.",
    criteria: [crit("durasi", "file", "Di bawah 2 detik"), crit("rasa", "audio", "Kedengeran berat dan tua")],
    stages: [stage("bunyi", "audio", "Generate bunyi pintu", ["audio"], ["durasi", "rasa"])],
  }),
  gerak: (request) => ({
    ...base, title: `${MONSTER} Rework`, goal: "Gerak balik badan dan recovery setelah Hit, tanpa kaki geser.",
    context_summary: `Versi B yang dipilih: badan bungkuk dan topi lebar. Marker Hit di detik 2,0. ${request.slice(0, 200)}`,
    limits: ["Versi aktif di game", "Mesh dan tekstur versi B"], risks: ["Recovery mungkin butuh lebih dari satu putaran."],
    criteria: [
      crit("siluet", "visual", "Badan bungkuk dan topi lebar kebaca"), crit("turn", "motion", "Balik badan tanpa kepatah"),
      crit("recovery", "motion", "Kaki kanan geser maksimal 0,15 stud setelah Hit"), crit("play", "runtime", "Serangan jalan waktu Play"), crit("takut", "human", "Pemain ragu sebelum sadar"),
    ],
    stages: [
      stage("gerak", "astra", "Animasi versi B", ["blender"], ["siluet", "turn", "recovery"]),
      stage("pasang", "claude", "Pasang ke controller", ["studio_read", "studio_edit"], ["play", "takut"], { kind: "integration", needs: ["gerak"] }),
    ],
  }),
};
const topicOf = (text: string) => {
  const t = text.toLowerCase();
  return /lampu/.test(t) ? "lampu" : /bangku/.test(t) ? "bangku" : /suara|pintu/.test(t) ? "suara" : /kaki|gerak|recovery|animasi/.test(t) ? "gerak" : null;
};
const TOPIC: Record<string, [string, string]> = { lampu: ["Tes lampu kedip", "Lighting"], bangku: ["Bangku dermaga", "Properti"], suara: ["Suara pintu", "Audio"], gerak: ["Rework 2", MONSTER] };

/** GLB kecil dari kotak-kotak, ukuran dalam stud. */
function glb(boxes: [number, number, number, number, number, number][]): Buffer {
  const at: number[] = [];
  const normal: number[] = [];
  for (const [x, y, z, w, h, d] of boxes) {
    for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) {
      const [u, v] = [(axis + 1) % 3, (axis + 2) % 3] as [number, number];
      const corner = (a: number, b: number) => {
        const p = [0, 0, 0];
        p[axis] = side; p[u] = a; p[v] = b;
        return [(x + (p[0]! * w) / 2) * 0.28, (y + (p[1]! * h) / 2) * 0.28, (z + (p[2]! * d) / 2) * 0.28];
      };
      const q = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
      for (const i of side > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]) {
        at.push(...q[i]!);
        normal.push(...[0, 1, 2].map((n) => (n === axis ? side : 0)));
      }
    }
  }
  const bin = Buffer.from(new Float32Array([...at, ...normal]).buffer);
  const n = at.length / 3;
  const range = (f: (...v: number[]) => number) => [0, 1, 2].map((k) => f(...at.filter((_, i) => i % 3 === k)));
  const json = JSON.stringify({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: "Bangku" }],
    materials: [{ name: "Kayu", pbrMetallicRoughness: { baseColorFactor: [0.38, 0.2, 0.09, 1], metallicFactor: 0, roughnessFactor: 0.85 } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: n, type: "VEC3", min: range(Math.min), max: range(Math.max) }, { bufferView: 1, componentType: 5126, count: n, type: "VEC3" }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: n * 12 }, { buffer: 0, byteOffset: n * 12, byteLength: n * 12 }], buffers: [{ byteLength: bin.length }],
  });
  const text = Buffer.from(json.padEnd(Math.ceil(Buffer.byteLength(json) / 4) * 4));
  const head = (size: number, kind: number) => Buffer.from(new Uint32Array([size, kind]).buffer);
  return Buffer.concat([Buffer.from("glTF"), head(2, 28 + text.length + bin.length), head(text.length, 0x4e4f534a), text, head(bin.length, 0x004e4942), bin]);
}

function creak(): Buffer {
  const rate = 22_050;
  const n = Math.floor(rate * 1.4);
  const out = Buffer.alloc(44 + n * 2);
  out.write("RIFF", 0); out.writeUInt32LE(36 + n * 2, 4); out.write("WAVEfmt ", 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write("data", 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    out.writeInt16LE(Math.round(Math.sin(t * 380 + Math.sin(t * 60) * 7) * Math.exp(-t * 1.8) * 9_000), 44 + i * 2);
  }
  return out;
}

const target = async () => {
  const w = world();
  return { key: `${w.place}:${w.mode}`, label: `${w.place} · ${w.mode} · simulasi` };
};
let calls = 0;
/** Aksi yang beneran kejadian di dunia palsu. Dipakai buat mastiin nggak ada yang jalan tanpa izin atau dobel. */
const happened = (what: string) => writeFileSync(`${DATA}/sim-aksi.log`, `${what}\n`, { flag: "a" });

async function build({ task, stage, role }: Job, ctx: RunContext): Promise<Outcome> {
  const dir = `assets/${task.id}`;
  mkdirSync(`${WORKSPACE}/${dir}`, { recursive: true });
  const act = async (what: string, req: Omit<Parameters<RunContext["act"]>[0], "callId" | "flags">) => {
    const callId = `sim-${process.pid}-${++calls}`;
    const { ok, note } = await ctx.act({ callId, flags: [], ...req });
    if (!ok) return note ?? "Owner nolak.";
    happened(what);
    await wait(900, ctx.signal);
    if (world().hang) await wait(1e9, ctx.signal);
    ctx.done(callId, true, "beres (simulasi)");
    return null;
  };
  const claim = (summary: string, adds: string[], rollback: string) => ({ summary, adds, changes: [], removes: [], rollback });
  await wait(700, ctx.signal);
  switch (stage.id) {
    case "lampu": {
      for (let i = 0; i < 24; i++) ctx.log("tool", `script_read ServerScriptService.Contoh${i}`);
      const no = await act(`edit ${task.id}`, {
        tool: "execute_luau", kind: "studio", target, claim: claim("Tambah satu lampu uji", ["Workspace.DuoStudio_Tes", "Workspace.DuoStudio_Tes.Tiang", "Workspace.DuoStudio_Tes.Kepala", "Workspace.DuoStudio_Tes.Kedip"], "Undo sekali di Studio, atau hapus folder DuoStudio_Tes."),
        input: { datamodel_type: "Edit", code: `local folder = Instance.new("Folder")\nfolder.Name = "DuoStudio_Tes"\nfolder.Parent = workspace\n-- percobaan ${stage.attempt}` },
      });
      if (no) return { report: `Lampu belum dipasang. ${no}`, files: [], clips: [] };
      ctx.log("image", saveUpload(readFileSync(`${MEDIA}/lampu.png`))!);
      return { report: "Satu folder uji berisi tiang, kepala, cahaya, dan script kedip. Kedipnya belum dilihat jalan.", files: [], clips: [] };
    }
    case "model": {
      const no = await act(`blender ${task.id}`, {
        tool: "execute_blender_code_for_cli", kind: "blender", target: async () => ({ key: dir, label: `Blender di latar belakang · ${dir}/scene.blend` }),
        claim: claim("Bikin bangku dari 5 balok kayu", ["bangku.glb", "preview.png"], "File di folder task bisa dibuang."), input: { code: "import bpy" },
      });
      if (no) return { report: `Model belum dibuat. ${no}`, files: [], clips: [] };
      writeFileSync(`${WORKSPACE}/${dir}/bangku.glb`, glb([[0, 0.85, 0, 4, 0.18, 1.2], [0, 1.35, -0.5, 4, 0.3, 0.14], [-1.6, 0.4, 0, 0.25, 0.8, 1], [1.6, 0.4, 0, 0.25, 0.8, 1], [0, 0.4, 0, 3, 0.16, 0.16]]));
      copyFileSync(`${MEDIA}/bangku.png`, `${WORKSPACE}/${dir}/preview.png`);
      return { report: "Bangku 4 x 1,5 stud, 60 segitiga, satu material.", files: [`${dir}/bangku.glb`, `${dir}/preview.png`], clips: [] };
    }
    case "bunyi": {
      const no = await act(`kredit ${task.id}`, {
        tool: "creative_generate_in_flow", kind: "credit", target: async () => ({ key: "eleven", label: "ElevenLabs · simulasi" }),
        cost: async () => ({ credits: world().credits, label: `Sekitar ${world().credits} kredit ElevenLabs` }),
        claim: claim("Generate satu bunyi pintu kayu", ["pintu-buka"], "Kredit yang kepakai nggak balik."), input: { prompt: "old heavy wooden door creak" },
      });
      if (no) return { report: `Bunyinya belum dibuat. ${no}`, files: [], clips: [] };
      writeFileSync(`${WORKSPACE}/${dir}/pintu-buka.wav`, creak());
      return { report: "Satu varian, 1,4 detik.", files: [`${dir}/pintu-buka.wav`], clips: [] };
    }
    case "gerak": {
      const n = Math.min(3, stage.attempt);
      copyFileSync(`${MEDIA}/gerak-${n}.mp4`, `${WORKSPACE}/${dir}/encounter.mp4`);
      copyFileSync(`${MEDIA}/siluet-${n}.png`, `${WORKSPACE}/${dir}/siluet.png`);
      const slip = [0.9, 0.62, 0.4][n - 1]!;
      return {
        report: `Percobaan ${stage.attempt}. Kaki kanan geser ${String(slip).replace(".", ",")} stud setelah Hit.`, files: [`${dir}/encounter.mp4`, `${dir}/siluet.png`],
        clips: [{
          file: `${dir}/encounter.mp4`, fps: 30, markers: [{ name: "Turn", time: 1 }, { name: "Hit", time: 2 }, { name: "Recovery", time: 2.4 }],
          cases: [{ name: "Turn kiri", time: 1, status: "pass", note: "Badan ikut muter" }, { name: "Recovery kaki kanan", time: 2.8, status: "fail", note: `Geser ${String(slip).replace(".", ",")} stud, target 0,15` }],
        }],
      };
    }
  }
  return { report: `${role.name} nggak punya contoh buat tahap ini.`, files: [], clips: [] };
}

function judge(task: Task, id: string) {
  const s = task.stages.find((x) => x.id === id)!;
  const said = (criterion: string, status: "pass" | "fail" | "untested", note: string) => ({ criterion, status, note, by: "chatgpt", at: 0 });
  const recommendation = { label: "Terima", effect: "Hasilnya dicatat." };
  if (/belum di(pasang|buat)/.test(s.report ?? "")) {
    return { verdict: "owner" as const, headline: "Belum ada yang dikerjakan.", summary: s.report ?? "", checks: task.brief!.criteria.map((c) => said(c.id, "untested", "Aksinya nggak dijalankan.")), corrections: [], recommendation };
  }
  if (id === "gerak") {
    return {
      verdict: "revise" as const, headline: "Kunci desain ini. Tahan integrasi.", summary: `Badan bungkuk dan topi lebarnya kebaca jelas. ${s.report!.split(". ")[1]} Target maksimal 0,15 stud.`,
      checks: [said("siluet", "pass", "Kebaca di gambar dan video"), said("turn", "pass", "Lihat detik 1,0"), said("recovery", "fail", s.report!.split(". ")[1]!)],
      corrections: [{ stage: "gerak", kind: "fix" as const, instruction: "Tahan versi B dan marker Hit. Kunci kaki kanan mulai detik 2,4 sampai pose akhir." }], recommendation,
    };
  }
  const HEAD: Record<string, string> = { lampu: "Visualnya masuk. Kedipnya belum terbukti.", model: "Bangkunya kebaca dan ukurannya pas.", bunyi: "File-nya beres. Rasanya perlu lu dengerin." };
  // Sengaja ngaku lulus semua: app yang harus nolak kalau buktinya nggak cocok.
  return { verdict: "pass" as const, headline: HEAD[id] ?? "Beres.", summary: s.report!, checks: task.brief!.criteria.map((c) => said(c.id, "pass", s.report!)), corrections: [], recommendation };
}

const answer = (more: Partial<ChatAnswer>): ChatAnswer => ({ reply: "", title: null, topic: null, consult: null, task: null, decisions: [], art_direction: null, ...more });
const agents: Agents = {
  workers: {} as Agents["workers"],
  coordinator: {
    async chat({ text, context }, ctx) {
      ctx.remember("sim");
      await wait(600, ctx.signal);
      if (text.startsWith("Jawaban dari")) return answer({ reply: "Kita uji dua momen: waktu pemain mulai curiga sama cara jalannya, dan waktu dia tahu harus menjauh. Badan bungkuk versi B dipertahanin.", decisions: [{ text: "Pakai versi B: badan bungkuk, topi lebar, marker Hit di detik 2,0.", project: false }] });
      if (/^tulis persis:/i.test(text)) {
        const reply = text.replace(/^tulis persis:\s*/i, "");
        for (let i = 40; i < reply.length; i += 40) ctx.partial?.(reply.slice(0, i)), await wait(80, ctx.signal);
        return answer({ reply, title: "Contoh isi pesan" });
      }
      const kind = /^(gimana|menurut|apa|kenapa)/i.test(text.trim()) ? null : topicOf(text);
      const [title, topic] = kind ? TOPIC[kind]! : [null, null];
      if (kind) return answer({ reply: "Siap. Gua susun brief-nya, nanti lu tinggal setujui.", title, topic, task: { request: text } });
      if (/ragu|takut|serem|encounter/i.test(text)) return answer({ title: "Rasa encounter", topic: MONSTER, consult: { role: "horror", question: "Kapan pemain harus mulai curiga, dan gimana ngujinya?" } });
      if (/arah visual/i.test(text)) return answer({ reply: "Ini usulannya. Cek bedanya dulu sebelum dipakai.", art_direction: "# Arah visual\n\n- Mood: danau sepi, ancaman pelan\n- Palet warna: hijau tua, biru malam, cahaya lentera\n- Yang harus dihindari: neon dan darah berlebihan\n" });
      return answer({ reply: context.includes("Keputusan yang dikunci owner:\n- ") ? `Yang gua pegang sekarang:\n\n${context.split("Keputusan yang dikunci owner:\n")[1]!.split("\n\n")[0]}` : "Belum ada keputusan yang dikunci di topik ini. Mau mulai dari mana?" });
    },
    async plan(task, { request, problems }, ctx) {
      await wait(1_200, ctx.signal);
      if (problems.length) throw new Error(problems.join(" "));
      const b = (BRIEFS[topicOf(task.request) ?? "lampu"] ?? BRIEFS.lampu!)(task.request);
      return task.briefVersion ? { ...b, limits: [...b.limits, `Catatan owner: ${request.split("\n\n")[1]}`] } : b;
    },
    async review(task, s, _prompt, ctx) {
      await wait(1_000, ctx.signal);
      return judge(task, s.id);
    },
  },
};
const worker: Worker = {
  status: async (r: Role) => (world().off?.includes(r.id) ? { state: "unavailable", note: "Login-nya udah nggak berlaku (simulasi)." } : { state: "ready", note: "" }),
  work: build,
  consult: async ({ role }, ctx) => (await wait(900, ctx.signal), role.id === "horror" ? "Uji dua momen. Kapan pemain curiga sama cara jalannya? Kapan dia tahu harus menjauh? Rekam dari jarak 12 stud sampai dia berbalik." : `Bisa. Ini jawaban contoh dari ${role.name}.`),
  transcript: async () => ({ title: "Chat lama", at: 0, lines: [], partial: false }),
  oldChats: async () => [{ id: "contoh", title: "Chat lama contoh", folder: "/simulasi", at: Date.now() }],
  adopt: async (_id, role) => ({ session: "sim", title: "Chat lama contoh", lines: [{ lane: "lu", text: "Warna atapnya apa?" }, { lane: role.id, text: "Merah bata." }] }),
};
agents.workers = { codex: worker, claude: worker };

start({ roles: new Roles(), build: () => agents, simulation: true, onStop() {} });
console.log(`Folder simulasi: ${root}`);
