import { refsIn } from "../refs.ts";
import { type ContextPack, COORDINATOR, type Lane, type Role, STATE_LABEL, tally, type Task, type Thread, type TimelineEvent, type ThreadNote, type VisualProposal } from "../shared.ts";
import type { Agents, RunContext } from "./agents.ts";
import { BadAction } from "./errors.ts";
import type { Flow } from "./flow.ts";
import type { Recall } from "./recall.ts";
import { decisionList, locked } from "./memory.ts";
import { readArtDirection } from "./art-direction.ts";
import type { Roles } from "./roles.ts";
import type { Store } from "./store.ts";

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

/**
 * Obrolan dengan owner. Lawan bicaranya ChatGPT: dia yang mutusin dijawab langsung, nanya peran
 * lain dulu, atau dijadiin task. Obrolan cuma bisa baca, jadi aman jalan barengan sama task.
 */
export class Chat {
  private active: { threadId: string; lane: Lane; abort: AbortController } | null = null;

  constructor(
    private store: Store,
    private agents: Agents,
    private roles: Roles,
    private flow: Flow,
    private hooks: { changed: () => void; event: (e: TimelineEvent) => void; partial?: (p: { threadId: string; lane: Lane; text: string }) => void },
    private recaller?: Recall,
  ) {}

  state() {
    return this.active && { threadId: this.active.threadId, lane: this.active.lane };
  }

  recover() {
    for (const t of this.store.threads()) {
      if (this.store.events(t.id).at(-1)?.lane === "lu" && !this.store.tasks().some((x) => x.threadId === t.id)) {
        this.log(t.id, "app", "error", "App ditutup sebelum pesan terakhir dijawab. Kirim ulang kalau masih perlu.");
      }
    }
  }

  /** `to`: "auto" berarti ChatGPT, kecuali owner nyebut @peran. */
  send(threadId: string | null, to: string, text: string, images: string[]): { threadId: string; done: Promise<void> } {
    if (this.active) throw new BadAction(`${this.name(this.active.lane)} masih ngejawab. Tunggu atau hentiin dulu.`);
    const message = text.trim();
    if (!message && !images.length) throw new BadAction("Pesannya masih kosong.");
    const role = to === "auto" ? (this.mentioned(message) ?? this.roles.coordinator()) : this.roles.get(to);
    if (!role) throw new BadAction("Perannya nggak ketemu.");
    if (!role.via) throw new BadAction(`${role.name} belum punya konektor, jadi belum bisa diajak ngobrol.`);
    const thread = threadId ? this.store.thread(threadId) : this.store.newThread(message.split("\n")[0]!.slice(0, 48) || "Gambar", null);
    if (!thread) throw new BadAction("Obrolannya nggak ketemu.");
    const context = this.context(thread, role);
    for (const name of images) this.log(thread.id, "lu", "image", name);
    if (message) this.log(thread.id, "lu", "message", message);
    this.store.saveThread({ ...thread, archived: false, deletedAt: null, updatedAt: Date.now() });
    const abort = new AbortController();
    this.active = { threadId: thread.id, lane: role.id, abort };
    this.hooks.changed();
    return { threadId: thread.id, done: this.reply(thread.id, role, message || "Lihat gambar ini.", images, context, abort.signal) };
  }

  /** Minta jawaban lain buat pesan owner yang terakhir. Jawaban lama tetap ada, dan task yang udah dibuat nggak dibikin dua kali. */
  retry(threadId: string): { done: Promise<void> } {
    if (this.active) throw new BadAction(`${this.name(this.active.lane)} masih ngejawab. Tunggu atau hentiin dulu.`);
    const thread = this.store.thread(threadId);
    const events = this.store.events(threadId);
    const at = events.findLastIndex((e) => e.lane === "lu" && e.kind === "message");
    if (!thread || at < 0) throw new BadAction("Belum ada pesan yang bisa dijawab ulang.");
    const after = events.slice(at + 1);
    const lane = after.findLast((e) => e.kind === "message" && e.lane !== "lu" && e.lane !== "app")?.lane;
    const role = (lane && this.roles.get(lane)?.via && this.roles.get(lane)) || this.mentioned(events[at]!.text) || this.roles.coordinator();
    const images = imagesBefore(events, at);
    const context = this.context(thread, role);
    this.log(threadId, "app", "message", `${role.name} diminta jawab ulang.`);
    const abort = new AbortController();
    this.active = { threadId, lane: role.id, abort };
    this.hooks.changed();
    const text = `Jawab ulang pesan ini dari awal, dengan cara yang lebih pas. Jangan bahas kalau ini jawaban ulang.\n\n${events[at]!.text}`;
    return { done: this.reply(threadId, role, text, images, context, abort.signal, after.some((e) => e.kind === "task" || e.kind === "decision")) };
  }

  /** Kirim ulang pesan owner yang udah diubah, di cabang baru. Obrolan aslinya nggak disentuh. */
  edit(threadId: string, eventId: number, text: string): { threadId: string; done: Promise<void> } {
    if (this.active) throw new BadAction(`${this.name(this.active.lane)} masih ngejawab. Tunggu atau hentiin dulu.`);
    if (!text.trim()) throw new BadAction("Pesannya masih kosong.");
    const from = this.store.thread(threadId);
    const events = this.store.events(threadId);
    const at = events.findIndex((e) => e.id === eventId && e.lane === "lu" && e.kind === "message");
    if (!from || at < 0) throw new BadAction("Pesan itu nggak bisa diubah.");
    const images = imagesBefore(events, at);
    const thread = this.copy(from, events.slice(0, at - images.length), "diedit");
    return this.send(thread.id, "auto", text, images);
  }

  stop() {
    if (!this.active) throw new BadAction("Lagi nggak ada yang ngejawab.");
    this.active.abort.abort();
  }

  shutdown() {
    this.active?.abort.abort();
  }

  oldChats(via: "codex" | "claude") {
    return this.agents.workers[via].oldChats();
  }

  /** Lanjutin chat lama jadi obrolan baru. Peran lain ikut dikasih isi yang ditampilin. */
  async adopt(via: "codex" | "claude", id: string): Promise<string> {
    if (this.active) throw new BadAction("Tunggu jawabannya selesai dulu.");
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

  private async reply(threadId: string, role: Role, text: string, images: string[], context: string, signal: AbortSignal, again = false) {
    try {
      if (role.id === COORDINATOR) await this.coordinate(threadId, text, images, context, signal, again);
      else {
        const upTo = this.last(threadId);
        const memory = await this.recall(threadId, role, text);
        const answer = await this.consult(threadId, role, `${[context, memory?.text].filter(Boolean).join("\n\n")}\n\n---\n\nPesan owner:\n\n${text}`, images, signal);
        this.log(threadId, role.id, "message", answer);
        this.save(threadId, role.id, { ...this.memory(threadId, role.id), seen: upTo });
      }
    } catch (e) {
      if (signal.aborted) this.log(threadId, "app", "message", "Jawaban dihentiin.");
      else this.log(threadId, "app", "error", `${this.name(this.active?.lane ?? role.id)} gagal ngejawab: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.active = null;
      const t = this.store.thread(threadId);
      if (t) this.store.saveThread({ ...t, updatedAt: Date.now() });
      this.hooks.changed();
    }
  }

  private async coordinate(threadId: string, text: string, images: string[], context: string, signal: AbortSignal, again: boolean) {
    const pack = await this.recall(threadId, this.roles.coordinator(), text);
    signal.throwIfAborted();
    const wantNote = this.wantNote(threadId);
    let ask = { text, images, context: [context, pack?.text, wantNote && "Obrolan ini udah panjang. Isi \"note\" dengan ringkasan terbaru dan pertanyaan yang belum terjawab."].filter(Boolean).join("\n\n") };
    for (let round = 0; ; round++) {
      const upTo = this.last(threadId);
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
          this.setLane(role.id);
          this.log(threadId, COORDINATOR, "internal", `Ke ${role.name}: ${consult.question}`);
          const upTo = this.last(threadId);
          const memory = await this.recall(threadId, role, consult.question);
          answer = await this.consult(threadId, role, `${[this.context(this.store.thread(threadId)!, role), memory?.text].filter(Boolean).join("\n\n")}\n\n---\n\nChatGPT nanya buat ngebantu owner:\n\n${consult.question}`, [], signal);
          this.log(threadId, role.id, "internal", answer);
          this.save(threadId, role.id, { ...this.memory(threadId, role.id), seen: upTo });
          this.setLane(COORDINATOR);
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
      if (out.task) this.flow.create(threadId, out.task.request, images);
      return;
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

  private setLane(lane: Lane) {
    if (this.active) this.active.lane = lane;
    this.hooks.changed();
  }

  private ctx(threadId: string, lane: Lane, signal: AbortSignal): RunContext {
    let sent = 0;
    return {
      partial: (text) => {
        if (signal.aborted || Date.now() - sent < 60) return;
        sent = Date.now();
        this.hooks.partial?.({ threadId, lane, text });
      },
      signal,
      log: (kind, value) => void (signal.aborted || kind === "message" || this.log(threadId, lane, kind, value)),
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
  private context(thread: Thread, role: Role): string {
    const { seen, session } = this.memory(thread.id, role.id);
    const note = session ? null : this.store.get<ThreadNote>(`note:${thread.id}`);
    const missed = this.store
      .events(thread.id)
      .filter((e) => e.id > seen && e.lane !== role.id && e.lane !== "app" && (e.kind === "message" || e.kind === "internal"))
      .map((e) => `${this.name(e.lane)}: ${e.text}`)
      .join("\n\n")
      .slice(-MAX_CONTEXT);
    const tasks = this.store.tasks().filter((t) => t.threadId === thread.id).slice(0, 10).map(describeTask).join("\n");
    const topics = [...new Set(this.store.threads().flatMap((t) => t.topic ?? []))];
    return [
      role.id === COORDINATOR && `Peran yang bisa kamu kasih kerjaan:\n${this.flow.roster(this.roles.all())}`,
      role.id === COORDINATOR && thread.autoTitle && `Obrolan ini belum punya judul atau topik yang tetap. Isi title, dan topic kalau udah jelas. Topik yang udah ada: ${topics.join(", ") || "belum ada"}.`,
      `Arah visual proyek:\n\n${readArtDirection()}`,
      `Keputusan yang dikunci owner:\n${decisionList(locked(this.store, thread.id))}`,
      note && `Ringkasan obrolan ini:\n${note.summary}${note.open.length ? `\nBelum terjawab:\n${note.open.map((q) => `- ${q}`).join("\n")}` : ""}`,
      missed && `Obrolan yang belum kamu lihat:\n\n${missed}`,
      tasks && `Task di obrolan ini:\n${tasks}`,
    ].filter(Boolean).join("\n\n");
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

  private log(threadId: string, lane: Lane, kind: TimelineEvent["kind"], text: string) {
    const event = this.store.addEvent({ taskId: threadId, lane, kind, text });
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
