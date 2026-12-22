import { type Asker, CHAT, type Chat as ChatState, type Proposal, type Task, type TimelineEvent } from "../shared.ts";
import type { Chatter, RunContext } from "./agents.ts";
import { BadAction } from "./errors.ts";
import type { Store } from "./store.ts";

interface Memory {
  session: string | null;
  /** Event terakhir yang udah diketahui AI ini. */
  seen: number;
}

const NAMES = { lu: "Pemilik game", chatgpt: "ChatGPT", claude: "Claude", app: "App" };
const MAX_CONTEXT = 12_000;

/**
 * Obrolan bebas bareng dua AI. Tiap AI punya sesi sendiri, dan setiap giliran dikasih isi obrolan
 * yang belum dia lihat, jadi user nggak perlu copy paste. Obrolan cuma bisa baca, jadi aman
 * jalan barengan sama task.
 */
export class Chat {
  private active: { lane: Asker; abort: AbortController } | null = null;

  constructor(
    private store: Store,
    private chatters: Record<Asker, Chatter>,
    private hooks: { changed: () => void; event: (e: TimelineEvent) => void },
  ) {}

  state(): ChatState {
    return { busy: this.active?.lane ?? null };
  }

  recover() {
    const last = this.store.events(CHAT).at(-1);
    if (last?.lane === "lu") {
      this.log("app", "error", "App ditutup sebelum pesan terakhir dijawab. Kirim ulang kalau masih perlu.");
    }
  }

  send(to: Asker, text: string, images: string[]): Promise<void> {
    if (this.active) throw new BadAction(`${NAMES[this.active.lane]} masih ngejawab. Tunggu atau hentiin dulu.`);
    const message = text.trim();
    if (!message && !images.length) throw new BadAction("Pesannya masih kosong.");
    const context = this.context(to);
    for (const name of images) this.log("lu", "image", name);
    if (message) this.log("lu", "message", message);
    const abort = new AbortController();
    this.active = { lane: to, abort };
    this.hooks.changed();
    return this.reply(to, message || "Lihat gambar ini.", images, context, abort.signal);
  }

  stop() {
    if (!this.active) throw new BadAction("Lagi nggak ada yang ngejawab.");
    this.active.abort.abort();
  }

  /** Mulai dari nol. Riwayat lama tetap kelihatan, tapi AI-nya nggak inget lagi. */
  reset() {
    if (this.active) throw new BadAction("Tunggu jawabannya selesai dulu.");
    const seen = this.log("app", "message", "Obrolan baru. Dua AI mulai dari nol.").id;
    for (const lane of ["chatgpt", "claude"] as const) this.save(lane, { session: null, seen });
  }

  shutdown() {
    this.active?.abort.abort();
  }

  private async reply(lane: Asker, text: string, images: string[], context: string, signal: AbortSignal) {
    const ctx: RunContext = {
      signal,
      log: (kind, value) => void (signal.aborted || this.log(lane, kind, value)),
      remember: (session) => this.save(lane, { ...this.memory(lane), session }),
    };
    const upTo = this.store.events(CHAT).at(-1)!.id;
    try {
      const answer = await this.chatters[lane].chat({ text, images, context, session: this.memory(lane).session }, ctx);
      signal.throwIfAborted();
      if (answer.text) this.log(lane, "message", answer.text);
      if (answer.proposal) this.log(lane, "proposal", JSON.stringify(answer.proposal satisfies Proposal));
      if (answer.artDirection) this.log(lane, "art_direction", answer.artDirection);
      this.save(lane, { ...this.memory(lane), seen: upTo });
    } catch (e) {
      if (signal.aborted) this.log("app", "message", "Jawaban dihentiin.");
      else this.log("app", "error", `${NAMES[lane]} gagal ngejawab: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.active = null;
      this.hooks.changed();
    }
  }

  /** Yang belum diketahui AI ini: obrolan dengan AI satunya, dan kondisi semua task. */
  private context(lane: Asker): string {
    const { seen } = this.memory(lane);
    const missed = this.store
      .events(CHAT)
      .filter((e) => e.id > seen && e.lane !== lane && e.lane !== "app" && e.kind === "message")
      .map((e) => `${NAMES[e.lane]}: ${e.text}`)
      .join("\n\n")
      .slice(-MAX_CONTEXT);
    const tasks = this.store.tasks().slice(0, 10).map(describeTask).join("\n");
    return [
      missed && `Obrolan yang belum kamu lihat, termasuk dengan AI satunya:\n\n${missed}`,
      tasks && `Task di app sekarang:\n${tasks}`,
    ].filter(Boolean).join("\n\n");
  }

  private memory(lane: Asker): Memory {
    return this.store.get<Memory>(`chat:${lane}`) ?? { session: null, seen: 0 };
  }

  private save(lane: Asker, memory: Memory) {
    this.store.set(`chat:${lane}`, memory);
  }

  private log(lane: TimelineEvent["lane"], kind: TimelineEvent["kind"], text: string) {
    const event = this.store.addEvent({ taskId: CHAT, lane, kind, text });
    this.hooks.event(event);
    return event;
  }
}

const STATUS: Record<Task["state"], string> = {
  briefing: "brief lagi ditulis", brief_ready: "brief nunggu disetujui", crafting: "aset lagi dibikin",
  building: "lagi dikerjain Claude", reviewing: "lagi di-review", result_ready: "hasil nunggu diterima",
  done: "selesai", stopped: "berhenti", failed: "gagal",
};

function describeTask(t: Task) {
  const more = t.state === "failed" ? t.error : t.review?.summary;
  return `- ${t.title} (tasks/${t.id}): ${STATUS[t.state]}${more ? `. ${more.slice(0, 200)}` : ""}`;
}
