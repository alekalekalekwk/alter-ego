import { refsIn } from "../refs.ts";
import { type Activity, type ContextPack, COORDINATOR, RUNNING, type EventMeta, type Lane, type Role, STATE_LABEL, tally, type Task, type Thread, type TimelineEvent, type ThreadNote, type VisualProposal } from "../shared.ts";
import type { Agents, RunContext } from "./agents.ts";
import { Access, pathsOf } from "./access.ts";
import { BadAction } from "./errors.ts";
import { redact } from "./facts.ts";
import { intentOf } from "./intent.ts";
import type { Flow } from "./flow.ts";
import type { Recall } from "./recall.ts";
import { decisionList, locked } from "./memory.ts";
import { readArtDirection } from "./art-direction.ts";
import type { Roles } from "./roles.ts";
import type { Store } from "./store.ts";
import { progressOf, roomOf, statusText } from "./team.ts";

interface Memory {
  session: string | null;
  /** Event terakhir yang udah diketahui peran ini. */
  seen: number;
  /** Buat cabang: lanjut dari sesi lama sampai giliran ini. */
  from?: { session: string; turn: string } | null;
}

const MAX_CONTEXT = 12_000;
/** Tiap sekian pesan, ChatGPT diminta ngeringkas obrolannya. */
const NOTE_EVERY = 14;
/** Berapa kali ChatGPT boleh nanya peran lain sebelum ngejawab. */
const MAX_CONSULT = 2;
/** Jawaban yang boleh ditulis barengan, lintas obrolan. Sisanya antre. */
const MAX_LIVE = 2;

interface Waiting {
  threadId: string;
  start: () => Promise<void>;
  done: () => void;
}

/**
 * Obrolan dengan owner. Tiap peran punya chat permanen sendiri. Di chat lain lawan bicaranya ChatGPT: dia yang mutusin dijawab langsung, nanya peran
 * lain dulu, atau dijadiin task. Obrolan cuma bisa baca, jadi aman jalan barengan sama task.
 */
export class Chat {
  /** Satu jawaban per obrolan. Kunci produksi di Flow nggak pernah disentuh dari sini. */
  private active = new Map<string, { lane: Lane; abort: AbortController }>();
  private waiting: Waiting[] = [];

  constructor(
    private store: Store,
    private agents: Agents,
    private roles: Roles,
    private flow: Flow,
    private hooks: { changed: () => void; event: (e: TimelineEvent) => void; partial?: (p: { threadId: string; lane: Lane; text: string }) => void },
    private recaller?: Recall,
    private access = new Access(store),
    /** Status peran dari eksekusi yang hidup. */
    private team: () => Record<string, Activity> = () => ({}),
  ) {}

  state() {
    const waiting: Record<string, number> = {};
    for (const w of this.waiting) waiting[w.threadId] = (waiting[w.threadId] ?? 0) + 1;
    return { chats: [...this.active].map(([threadId, a]) => ({ threadId, lane: a.lane })), waiting };
  }

  /** Bikin chat permanen buat peran yang belum punya. Peran baru dari konfigurasi ikut dapet. */
  rooms() {
    for (const r of this.roles.all()) {
      if (r.id === COORDINATOR) continue;
      const old = this.store.thread(roomOf(r.id));
      if (!old) this.store.saveThread({ id: roomOf(r.id), title: r.name, topic: null, pinned: false, archived: false, autoTitle: false, role: r.id, createdAt: Date.now(), updatedAt: Date.now() });
      else if (old.title !== r.name) this.store.saveThread({ ...old, title: r.name });
    }
  }

  /** Obrolan utama dengan ChatGPT. Yang udah ada dipakai terus, jadi riwayatnya nggak pindah. */
  main(): string {
    const saved = this.store.get<string>("main");
    const usable = (t?: Thread) => !!t && !t.role && !t.deletedAt && !t.archived;
    if (saved && usable(this.store.thread(saved))) return saved;
    const busy = this.store.tasks().find((t) => !["done", "cancelled"].includes(t.state) && usable(this.store.thread(t.threadId)));
    const next = (busy && this.store.thread(busy.threadId)) ?? this.store.threads().find(usable) ?? this.store.newThread("Obrolan utama", null);
    this.store.set("main", next.id);
    return next.id;
  }

  private busy(threadId: string) {
    const a = this.active.get(threadId);
    if (a) throw new BadAction(`${this.name(a.lane)} masih ngejawab di sini. Tunggu atau hentiin dulu.`);
  }

  /** Jalanin sekarang, atau antre kalau obrolan ini masih dijawab atau udah kebanyakan yang jalan. */
  private line(threadId: string, start: () => Promise<void>): Promise<void> {
    return new Promise((done) => {
      this.waiting.push({ threadId, start, done });
      this.pump();
    });
  }

  private pump() {
    for (const w of [...this.waiting]) {
      if (this.active.size >= MAX_LIVE) break;
      if (this.active.has(w.threadId)) continue;
      this.waiting.splice(this.waiting.indexOf(w), 1);
      // start() langsung nandain obrolannya aktif sebelum nunggu apa pun.
      void w.start().finally(() => (w.done(), this.pump()));
    }
    this.hooks.changed();
  }

  private begin(threadId: string, lane: Lane): AbortController {
    const abort = new AbortController();
    this.active.set(threadId, { lane, abort });
    this.hooks.changed();
    return abort;
  }

  recover() {
    for (const t of this.store.threads()) {
      const last = this.store.events(t.id).at(-1);
      if (last?.lane === "lu" && last.kind !== "tool" && !this.store.tasks().some((x) => x.threadId === t.id)) {
        this.log(t.id, "app", "error", "App ditutup sebelum pesan terakhir dijawab. Kirim ulang kalau masih perlu.");
      }
    }
  }

  /** `to`: "auto" berarti ChatGPT, kecuali owner nyebut @peran. */
  send(threadId: string | null, to: string, text: string, images: string[]): { threadId: string; done: Promise<void> } {
    const message = text.trim();
    if (!message && !images.length) throw new BadAction("Pesannya masih kosong.");
    const own = threadId ? this.store.thread(threadId)?.role : undefined;
    const role = own ? this.roles.get(own) : to === "auto" ? (this.mentioned(message) ?? this.roles.coordinator()) : this.roles.get(to);
    if (!role) throw new BadAction("Perannya nggak ketemu.");
    if (!role.via) throw new BadAction(`${role.name} belum punya konektor, jadi belum bisa diajak ngobrol.`);
    const thread = threadId ? this.store.thread(threadId) : this.store.newThread(message.split("\n")[0]!.slice(0, 48) || "Gambar", null);
    if (!thread) throw new BadAction("Obrolannya nggak ketemu.");
    const first = this.last(thread.id);
    for (const name of images) this.log(thread.id, "lu", "image", name);
    if (message) this.log(thread.id, "lu", "message", message);
    this.store.saveThread({ ...thread, archived: false, deletedAt: null, updatedAt: Date.now() });
    if (this.answered(thread, role, message, images)) {
      this.hooks.changed();
      return { threadId: thread.id, done: Promise.resolve() };
    }
    const upTo = this.last(thread.id);
    const done = this.line(thread.id, async () => {
      const { signal } = this.begin(thread.id, role.id);
      // Pesan ini dan yang antre setelahnya nggak ikut dihitung sebagai "obrolan yang belum dilihat".
      const context = this.context(this.store.thread(thread.id)!, role, first);
      await this.reply(thread.id, role, message || "Lihat gambar ini.", images, context, signal, false, upTo);
    });
    return { threadId: thread.id, done };
  }

  /** Yang bisa dijawab dari data app dijawab langsung, tanpa manggil model dan tanpa ganggu worker. */
  private answered(thread: Thread, role: Role, text: string, images: string[]): boolean {
    if (!text || images.length) return false;
    const intent = intentOf(text);
    const team = this.team();
    const run = this.flow.state().run;
    // Di obrolan ChatGPT, yang ditanya worker yang lagi jalan buat obrolan itu.
    const about = thread.role ?? (run && this.store.task(run.taskId)?.threadId === thread.id ? run.role : null);
    const a = about ? team[about] : undefined;
    if (!about || !a) return false;
    const meta = (more: Partial<EventMeta> = {}): EventMeta => ({ room: thread.role ?? null, from: "app", to: "lu", type: "step", taskId: a.task?.id ?? null, stage: a.task?.stage || null, attempt: a.task?.attempt ?? null, topic: a.task?.topic ?? null, threadId: thread.id, artifacts: [], status: null, ...more });
    if (intent === "status" && (thread.role || a.state !== "ready")) {
      this.log(thread.id, "app", "status", statusText(this.store, this.name(about), a), meta());
      return true;
    }
    if (intent === "preview" && thread.role) {
      const made = this.latest(role.id);
      if (!made) return false;
      this.log(thread.id, "app", "status", `Hasil terakhir ${role.name} dari task "${made.task.title}", tahap ${made.stage}, percobaan ${made.attempt}.`, meta({ taskId: made.task.id, stage: made.stage, attempt: made.attempt, artifacts: made.ids }));
      return true;
    }
    if (!thread.role || (intent !== "stop" && intent !== "change")) return false;
    const live = a.task && !["done", "cancelled"].includes(this.store.task(a.task.id)?.state ?? "done") ? a.task.id : null;
    if (intent === "stop") {
      if (run?.role !== role.id) return false;
      this.log(thread.id, "app", "intent", JSON.stringify({ intent, text, taskId: run.taskId }), meta());
      return true;
    }
    this.log(thread.id, "app", "intent", JSON.stringify({ intent, text, taskId: live }), meta());
    return false;
  }

  private latest(role: string) {
    for (const task of this.store.tasks()) {
      const mine = new Set(task.stages.filter((s) => s.role === role).map((s) => s.id));
      const last = task.artifacts.findLast((a) => mine.has(a.stage) && a.kind !== "file");
      if (last) return { task, stage: last.stage, attempt: last.attempt, ids: task.artifacts.filter((a) => a.stage === last.stage && a.attempt === last.attempt).map((a) => a.id) };
    }
  }

  /** Owner milih mau diapain pesannya. Kartu yang sama cuma bisa dijawab sekali. */
  choose(threadId: string, eventId: number, what: "note" | "scope" | "task" | "pause" | "stop" | "resume" | "talk") {
    const e = this.store.event(eventId);
    const thread = this.store.thread(threadId);
    if (!thread || e?.taskId !== threadId || e.kind !== "intent") throw new BadAction("Pilihannya nggak ketemu.");
    if (this.store.get(`chose:${eventId}`)) throw new BadAction("Ini udah dijawab.");
    const { text, taskId } = JSON.parse(e.text) as { text: string; taskId: string | null };
    if (what !== "talk" && what !== "task" && !taskId) throw new BadAction("Nggak ada task yang lagi jalan.");
    if (what === "note") this.flow.note(taskId!, text, thread.role ?? COORDINATOR);
    if (what === "scope") this.flow.rescope(taskId!, text, thread.role ?? COORDINATOR);
    if (what === "pause") this.flow.pause(taskId!, true);
    if (what === "stop") this.flow.stop(taskId!);
    if (what === "resume") this.flow.resume(taskId!);
    // Task baru selalu mulai dari brief ChatGPT, dan antre di belakang yang lagi jalan.
    if (what === "task") this.flow.create(this.main(), text);
    this.store.set(`chose:${eventId}`, what);
    this.hooks.event(this.store.patchMeta(eventId, { detail: what })!);
    this.hooks.changed();
  }

  /** Minta jawaban lain buat pesan owner yang terakhir. Jawaban lama tetap ada, dan task yang udah dibuat nggak dibikin dua kali. */
  retry(threadId: string): { done: Promise<void> } {
    this.busy(threadId);
    const thread = this.store.thread(threadId);
    const events = this.store.events(threadId);
    const at = events.findLastIndex((e) => e.lane === "lu" && e.kind === "message");
    if (!thread || at < 0) throw new BadAction("Belum ada pesan yang bisa dijawab ulang.");
    const after = events.slice(at + 1);
    const lane = after.findLast((e) => e.kind === "message" && e.lane !== "lu" && e.lane !== "app")?.lane;
    const role = (thread.role && this.roles.get(thread.role)) || (lane && this.roles.get(lane)?.via && this.roles.get(lane)) || this.mentioned(events[at]!.text) || this.roles.coordinator();
    const images = imagesBefore(events, at);
    const context = this.context(thread, role);
    this.log(threadId, "app", "message", `${role.name} diminta jawab ulang.`);
    const text = `Jawab ulang pesan ini dari awal, dengan cara yang lebih pas. Jangan bahas kalau ini jawaban ulang.\n\n${events[at]!.text}`;
    return { done: this.line(threadId, () => this.reply(threadId, role, text, images, context, this.begin(threadId, role.id).signal, after.some((e) => e.kind === "task" || e.kind === "decision"))) };
  }

  /** Kirim ulang pesan owner yang udah diubah, di cabang baru. Obrolan aslinya nggak disentuh. */
  edit(threadId: string, eventId: number, text: string): { threadId: string; done: Promise<void> } {
    this.busy(threadId);
    if (this.store.thread(threadId)?.role) throw new BadAction("Pesan di chat peran nggak bisa dicabangin. Kirim pesan baru aja.");
    if (!text.trim()) throw new BadAction("Pesannya masih kosong.");
    const from = this.store.thread(threadId);
    const events = this.store.events(threadId);
    const at = events.findIndex((e) => e.id === eventId && e.lane === "lu" && e.kind === "message");
    if (!from || at < 0) throw new BadAction("Pesan itu nggak bisa diubah.");
    const images = imagesBefore(events, at);
    const thread = this.copy(from, events.slice(0, at - images.length), "diedit");
    return this.send(thread.id, "auto", text, images);
  }

  /** Hentiin jawaban di obrolan ini, termasuk yang masih antre. Task produksi nggak kesentuh. */
  stop(threadId?: string) {
    const mine = [...this.active].filter(([id]) => !threadId || id === threadId);
    const queued = this.waiting.filter((w) => !threadId || w.threadId === threadId);
    if (!mine.length && !queued.length) throw new BadAction("Lagi nggak ada yang ngejawab.");
    this.waiting = this.waiting.filter((w) => !queued.includes(w));
    for (const w of queued) w.done();
    for (const [, a] of mine) a.abort.abort();
    this.hooks.changed();
  }

  shutdown() {
    this.waiting = [];
    for (const a of this.active.values()) a.abort.abort();
  }

  oldChats(via: "codex" | "claude") {
    return this.agents.workers[via].oldChats();
  }

  /** Lanjutin chat lama jadi obrolan baru. Peran lain ikut dikasih isi yang ditampilin. */
  async adopt(via: "codex" | "claude", id: string): Promise<string> {
    const role = via === "codex" ? this.roles.coordinator() : this.roles.all().find((r) => r.via === "claude");
    if (!role) throw new BadAction("Nggak ada peran yang pakai Claude.");
    const { session, title, lines } = await this.agents.workers[via].adopt(id, role);
    const thread = this.store.saveThread({ ...this.store.newThread(title, null), autoTitle: false });
    for (const l of lines) this.log(thread.id, l.lane === "lu" ? "lu" : role.id, "message", l.text);
    const seen = this.log(thread.id, "app", "message", `Sampai sini isi chat lamanya. ${role.name} masih inget semuanya, dan yang asli nggak berubah.`).id;
    this.save(thread.id, role.id, { session, seen });
    this.hooks.changed();
    return thread.id;
  }

  /** Obrolan baru dengan isi sampai pesan ini. Ingatan peran dimulai dari isi yang disalin. */
  branch(threadId: string, eventId: number): string {
    const from = this.store.thread(threadId);
    const events = this.store.events(threadId).filter((e) => e.id <= eventId);
    if (!from || events.at(-1)?.id !== eventId) throw new BadAction("Pesannya nggak ketemu.");
    const thread = this.copy(from, events, "cabang");
    this.hooks.changed();
    return thread.id;
  }

  private copy(from: Thread, events: TimelineEvent[], why: string): Thread {
    const thread = this.store.saveThread({ ...this.store.newThread(`${from.title.replace(/ \((cabang|diedit)\)$/, "")} (${why})`, from.topic), autoTitle: false });
    let start: Memory | null = null;
    for (const e of events) {
      if (!["message", "image", "internal"].includes(e.kind)) continue;
      const { id } = this.store.addEvent({ taskId: thread.id, lane: e.lane, kind: e.kind, text: e.text }, e.at);
      // Gambar yang udah kesimpan ikut kebawa, jadi tetap tampil walau file aslinya udah nggak ada.
      for (const { to } of refsIn(e.text)) {
        const kept = this.store.get(`pic:${e.id}:${to}`);
        if (kept) this.store.set(`pic:${id}:${to}`, kept);
      }
      const from = this.store.get<{ session: string; turn: string }>(`turn:${e.id}`);
      if (from) {
        start = { session: null, seen: id, from };
        this.store.set(`turn:${id}`, from);
      }
    }
    // Ingatan ChatGPT ikut kalau gilirannya kecatat. Sisanya dikasih lewat isi obrolan.
    if (start) this.save(thread.id, COORDINATOR, start);
    return thread;
  }

  private mentioned(text: string): Role | undefined {
    const word = /(?:^|\s)@([\p{L}\d-]+)/u.exec(text)?.[1]?.toLowerCase();
    return word ? this.roles.all().find((r) => r.id === word || r.name.toLowerCase().split(" ").includes(word)) : undefined;
  }

  private async reply(threadId: string, role: Role, text: string, images: string[], context: string, signal: AbortSignal, again = false, asked = this.last(threadId)) {
    try {
      if (role.id === COORDINATOR) await this.coordinate(threadId, text, images, context, signal, again, asked);
      else {
        const memory = await this.recall(threadId, role, text);
        const answer = await this.consult(threadId, role, `${[context, memory?.text].filter(Boolean).join("\n\n")}\n\n---\n\nPesan owner:\n\n${text}`, images, signal);
        this.log(threadId, role.id, "message", answer);
        this.save(threadId, role.id, { ...this.memory(threadId, role.id), seen: asked });
      }
    } catch (e) {
      if (signal.aborted) this.log(threadId, "app", "message", "Jawaban dihentiin.");
      else this.log(threadId, "app", "error", `${this.name(this.active.get(threadId)?.lane ?? role.id)} gagal ngejawab: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.active.delete(threadId);
      const t = this.store.thread(threadId);
      if (t) this.store.saveThread({ ...t, updatedAt: Date.now() });
      this.hooks.changed();
    }
  }

  private async coordinate(threadId: string, text: string, images: string[], context: string, signal: AbortSignal, again: boolean, asked: number) {
    const pack = await this.recall(threadId, this.roles.coordinator(), text);
    signal.throwIfAborted();
    const wantNote = this.wantNote(threadId);
    let ask = { text, images, context: [context, pack?.text, wantNote && "Obrolan ini udah panjang. Isi \"note\" dengan ringkasan terbaru dan pertanyaan yang belum terjawab."].filter(Boolean).join("\n\n") };
    for (let round = 0; ; round++) {
      const upTo = round ? this.last(threadId) : asked;
      const memory = this.memory(threadId, COORDINATOR);
      let turn: { session: string; turn: string } | null = null;
      const out = await this.agents.coordinator.chat(
        { ...ask, session: memory.session, from: memory.from },
        { ...this.ctx(threadId, COORDINATOR, signal), turn: (session, id) => (turn = { session, turn: id }) },
      );
      signal.throwIfAborted();
      this.save(threadId, COORDINATOR, { ...this.memory(threadId, COORDINATOR), seen: upTo });
      this.rename(threadId, out.title, out.topic);
      if (out.reply.trim()) {
        const { id } = this.log(threadId, COORDINATOR, "message", out.reply);
        if (turn) this.store.set(`turn:${id}`, turn);
      }
      if (out.note?.summary) this.store.set(`note:${threadId}`, { ...out.note, upTo, at: Date.now() } satisfies ThreadNote);
      if (pack && out.conflicts?.length) {
        this.recaller?.report(out.conflicts.flatMap((c) => {
          const [a, b] = [pack.items[c.a - 1], pack.items[c.b - 1]];
          return a && b ? [{ about: c.about.slice(0, 120), a: { doc: a.doc, says: c.a_says.slice(0, 300) }, b: { doc: b.doc, says: c.b_says.slice(0, 300) }, by: "ChatGPT" }] : [];
        }));
      }
      const { consult } = out;
      if (consult && round < MAX_CONSULT) {
        const role = this.roles.get(consult.role);
        let answer: string;
        if (!role?.via || role.id === COORDINATOR) answer = `Peran "${consult.role}" nggak bisa ditanya sekarang karena belum nyambung.`;
        else {
          this.setLane(threadId, role.id);
          const meta = (type: "question" | "answer"): EventMeta => ({
            room: role.id, from: type === "question" ? COORDINATOR : role.id, to: type === "question" ? role.id : COORDINATOR, type, taskId: null, stage: null, attempt: null,
            topic: this.store.thread(threadId)?.topic ?? null, threadId, artifacts: [], status: "sent",
          });
          const asked = this.log(threadId, COORDINATOR, "internal", `Ke ${role.name}: ${consult.question}`, meta("question"));
          const upTo = this.last(threadId);
          const memory = await this.recall(threadId, role, consult.question);
          answer = await this.consult(threadId, role, `${[this.context(this.store.thread(threadId)!, role), memory?.text].filter(Boolean).join("\n\n")}\n\n---\n\nChatGPT nanya buat ngebantu owner:\n\n${consult.question}`, [], signal);
          this.store.patchMeta(asked.id, { status: "delivered" });
          this.log(threadId, role.id, "internal", answer, { ...meta("answer"), status: "delivered" });
          this.save(threadId, role.id, { ...this.memory(threadId, role.id), seen: upTo });
          this.setLane(threadId, COORDINATOR);
        }
        ask = { text: `Jawaban dari ${role?.name ?? consult.role}:\n\n${answer}\n\nLanjutin jawaban kamu ke owner.`, images: [], context: "" };
        continue;
      }
      // Jawaban ulang nggak boleh bikin task atau usulan yang sama dua kali.
      if (again) return;
      for (const d of out.decisions) {
        const saved = this.flow.lock(threadId, { ...d, source: "Usulan ChatGPT", status: "proposed" });
        this.log(threadId, COORDINATOR, "decision", saved.id);
      }
      if (out.art_direction) {
        this.store.set("visual:proposal", { text: out.art_direction, from: "ChatGPT", reason: "Diusulin di obrolan", at: Date.now() } satisfies VisualProposal);
        this.log(threadId, COORDINATOR, "art_direction", out.art_direction);
      }
      if (out.control) this.control(threadId, out.control);
      if (out.task) this.flow.create(threadId, out.task.request, images);
      return;
    }
  }

  /** Perintah terstruktur dari ChatGPT. Jeda selalu aman, jadi langsung dijalanin. Sisanya nunggu klik owner. */
  private control(threadId: string, c: { action: "pause" | "resume" | "stop"; task: string }) {
    const t = this.store.task(c.task);
    const say = (text: string) => void this.log(threadId, "app", "status", text);
    if (!t) return say(`ChatGPT minta ${c.action} buat task "${c.task}", tapi task itu nggak ada.`);
    if (c.action !== "pause") {
      const can = c.action === "stop" ? RUNNING.includes(t.state) : ["stopped", "failed", "held"].includes(t.state);
      return can ? void this.log(threadId, "app", "intent", JSON.stringify({ intent: "control", action: c.action, text: t.title, taskId: t.id })) : say(`${t.title} nggak bisa di-${c.action} dari kondisinya sekarang.`);
    }
    try {
      this.flow.pause(t.id, true);
      say(this.store.task(t.id)!.state === "stopped" ? `**${t.title} udah dijeda.** Nggak ada proses yang jalan.` : `**Jeda diminta buat ${t.title}.** Langkah yang lagi jalan diselesaiin dulu, dan statusnya baru jadi Dijeda sesudah prosesnya berhenti.`);
    } catch (e) {
      say(`${t.title} nggak dijeda. ${e instanceof Error ? e.message : e}`);
    }
  }

  private consult(threadId: string, role: Role, prompt: string, images: string[], signal: AbortSignal) {
    return this.agents.workers[role.via!].consult({ role, prompt, images, session: this.memory(threadId, role.id).session }, this.ctx(threadId, role.id, signal));
  }

  /** Catatan yang relevan, diambil app sendiri tiap ada pesan. Kalau gagal, obrolannya tetap jalan. */
  private async recall(threadId: string, role: Role, query: string): Promise<ContextPack | null> {
    if (!this.recaller) return null;
    const thread = this.store.thread(threadId);
    const before = this.store.events(threadId).filter((e) => e.kind === "message" && e.lane !== "app").slice(-5, -1).map((e) => e.text.slice(0, 600));
    try {
      return await this.recaller.recall({ role: role.id, threadId, query: query.slice(0, 4_000), hint: [thread?.topic, thread?.title, ...before].filter(Boolean).join("\n"), session: this.memory(threadId, role.id).session });
    } catch (e) {
      this.log(threadId, "app", "error", `Memory proyek nggak kebaca: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  private wantNote(threadId: string): boolean {
    const note = this.store.get<ThreadNote>(`note:${threadId}`);
    return this.store.events(threadId).filter((e) => e.kind === "message" && e.lane !== "app" && e.id > (note?.upTo ?? 0)).length >= NOTE_EVERY;
  }

  private setLane(threadId: string, lane: Lane) {
    const a = this.active.get(threadId);
    if (a) a.lane = lane;
    this.hooks.changed();
  }

  private ctx(threadId: string, lane: Lane, signal: AbortSignal): RunContext {
    let sent = 0;
    const thread = this.store.thread(threadId);
    const ids = new Map<string, number>();
    const can = (this.roles.get(lane)?.can ?? []).filter((c) => c === "studio_read");
    return {
      sandbox: (programs) => this.access.sandbox(lane, null, programs),
      explain: (output) => this.access.explain(lane, null, output),
      file: async (tool, input) => {
        const q = pathsOf(tool, input);
        if (!q) return null;
        for (const path of q.paths) {
          const v = this.access.use({ role: lane, can, op: q.op, path, taskId: null }, tool);
          if (v.verdict !== "allow") return { ok: false, note: `${v.why} Obrolan nggak bisa minta izin. Kasih tahu owner buat ngatur di Pengaturan, Izin folder.` };
        }
        return { ok: true };
      },
      partial: (text) => {
        if (signal.aborted || Date.now() - sent < 60) return;
        sent = Date.now();
        this.hooks.partial?.({ threadId, lane, text });
      },
      signal,
      detail: (id, text) => {
        const at = ids.get(id);
        const e = at && text.trim() && this.store.patchMeta(at, { detail: redact(text).slice(0, 8_000) });
        if (e) this.hooks.event(e);
      },
      log: (kind, value, more) => {
        if (signal.aborted || kind === "message" || kind === "progress") return;
        const e = this.log(threadId, lane, kind, value, { room: lane === COORDINATOR ? null : lane, from: lane, to: "lu", type: "step", taskId: null, stage: null, attempt: null, topic: thread?.topic ?? null, threadId, artifacts: [], status: null });
        if (more?.id) ids.set(more.id, e.id);
      },
      remember: (session) => {
        this.save(threadId, lane, { ...this.memory(threadId, lane), session, from: null });
        this.recaller?.bind(threadId, lane, session);
      },
      usage() {},
      // Nggak ada yang bisa dimintain izin dari obrolan.
      act: async () => ({ ok: false, note: "Obrolan cuma bisa baca. Yang ngubah sesuatu harus lewat task." }),
      done() {},
    };
  }

  private rename(threadId: string, title: string | null, topic: string | null) {
    const t = this.store.thread(threadId);
    if (!t?.autoTitle || (!title && !topic)) return;
    this.store.saveThread({ ...t, title: title?.trim().slice(0, 60) || t.title, topic: topic?.trim().slice(0, 40) || t.topic, autoTitle: !topic?.trim() });
  }

  /** Yang belum diketahui peran ini, plus keputusan dan task di topik yang sama aja. */
  private context(thread: Thread, role: Role, before = Number.MAX_SAFE_INTEGER): string {
    const { seen, session } = this.memory(thread.id, role.id);
    const note = session ? null : this.store.get<ThreadNote>(`note:${thread.id}`);
    const missed = this.store
      .events(thread.id)
      .filter((e) => e.id > seen && e.id <= before && e.lane !== role.id && e.lane !== "app" && (e.kind === "message" || e.kind === "internal"))
      .map((e) => `${this.name(e.lane)}: ${e.text}`)
      .join("\n\n")
      .slice(-MAX_CONTEXT);
    const own = this.store.tasks().filter((t) => (thread.role ? t.stages.some((s) => s.role === thread.role) : t.threadId === thread.id));
    const tasks = own.slice(0, thread.role ? 5 : 10).map(describeTask).join("\n");
    // Chat peran ikut keputusan dari topik kerjaan yang lagi dia pegang.
    const from = (thread.role && own.find((t) => !["done", "cancelled"].includes(t.state))?.threadId) || thread.id;
    const topics = [...new Set(this.store.threads().flatMap((t) => t.topic ?? []))];
    return [
      role.id === COORDINATOR && `Peran yang bisa kamu kasih kerjaan:\n${this.flow.roster(this.roles.all())}`,
      role.id === COORDINATOR && thread.autoTitle && `Obrolan ini belum punya judul atau topik yang tetap. Isi title, dan topic kalau udah jelas. Topik yang udah ada: ${topics.join(", ") || "belum ada"}.`,
      `Arah visual proyek:\n\n${readArtDirection()}`,
      `Keputusan yang dikunci owner:\n${decisionList(locked(this.store, from))}`,
      note && `Ringkasan obrolan ini:\n${note.summary}${note.open.length ? `\nBelum terjawab:\n${note.open.map((q) => `- ${q}`).join("\n")}` : ""}`,
      missed && `Obrolan yang belum kamu lihat:\n\n${missed}`,
      tasks && `${thread.role ? "Task yang kamu pegang" : "Task di obrolan ini"}:\n${tasks}`,
      thread.role && this.work(thread.role),
      role.id === COORDINATOR && this.news(seen),
    ].filter(Boolean).join("\n\n");
  }

  /** Kerjaan peran ini di task yang lagi jalan, supaya obrolannya nyambung walau sesinya beda. */
  private work(role: string): string {
    const run = this.flow.state().run;
    const t = this.store.tasks().find((x) => (run?.role === role ? x.id === run.taskId : x.stages.some((s) => s.role === role && s.attempt > 0)));
    const s = t && ((run?.role === role && t.stages.find((x) => x.id === run.stage)) || t.stages.findLast((x) => x.role === role && x.attempt > 0));
    if (!t || !s) return "";
    const steps = progressOf(this.store, t.id, s.id, s.attempt).map((x) => `- [${{ done: "selesai", active: "lagi", todo: "belum" }[x.status]}] ${x.text}`);
    const said = this.store.events(t.id).filter((e) => e.meta?.stage === s.id && e.kind === "message").slice(-6).map((e) => `${this.name(e.lane)}: ${e.text.slice(0, 1_200)}`);
    return `Kerjaan kamu ${run?.role === role ? "yang lagi jalan di proses terpisah" : "yang terakhir"}: "${s.title}" di task ${t.title}, percobaan ${s.attempt}.\n${steps.join("\n")}\n\nCatatan terakhirnya:\n\n${said.join("\n\n")}`;
  }

  /** Yang kejadian di chat peran lain. Cuma hasil, masalah, dan arahan owner, bukan seluruh obrolannya. */
  private news(seen: number): string {
    const all = this.store.news(seen).map((e) => {
      const task = e.meta!.taskId && this.store.task(e.meta!.taskId)?.title;
      const what = { result: "Hasil dari", blocked: "Masalah di", note: "Catatan owner lewat", scope: "Perubahan scope dari owner lewat" }[e.meta!.type as "result" | "blocked" | "note" | "scope"];
      return `- ${what} ${this.name(e.meta!.room ?? e.lane)}${task ? ` (${task})` : ""}: ${e.text.replace(/\s+/g, " ").slice(0, 500)}`;
    });
    return all.length ? `Kabar tim sejak terakhir kamu ngobrol di sini:\n${all.join("\n")}` : "";
  }

  private name(lane: Lane) {
    return lane === "lu" ? "Owner" : (this.roles.get(lane)?.name ?? lane);
  }

  private last(threadId: string) {
    return this.store.events(threadId).at(-1)?.id ?? 0;
  }

  private memory(threadId: string, role: string): Memory {
    return this.store.get<Memory>(`chat:${threadId}:${role}`) ?? { session: null, seen: 0 };
  }

  private save(threadId: string, role: string, memory: Memory) {
    this.store.set(`chat:${threadId}:${role}`, memory);
  }

  private log(threadId: string, lane: Lane, kind: TimelineEvent["kind"], text: string, meta?: EventMeta) {
    const event = this.store.addEvent({ taskId: threadId, lane, kind, text, meta });
    this.hooks.event(event);
    return event;
  }
}

/** Gambar yang dikirim barengan sama pesan ini. */
function imagesBefore(events: TimelineEvent[], at: number): string[] {
  const out: string[] = [];
  for (let i = at - 1; i >= 0 && events[i]!.lane === "lu" && events[i]!.kind === "image"; i--) out.unshift(events[i]!.text);
  return out;
}

function describeTask(t: Task) {
  const { pass, fail, untested } = tally(t);
  const more = t.error ?? t.decision?.text ?? t.reviews.at(-1)?.headline;
  return `- ${t.title} (tasks/${t.id}, brief v${t.briefVersion}): ${STATE_LABEL[t.state]}. ${pass} lulus, ${fail} gagal, ${untested} belum diuji.${more ? ` ${more.slice(0, 300)}` : ""}`;
}
