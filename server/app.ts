import { createReadStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { z } from "zod";
import { type AccessLevel, type AccessTerm, CATEGORIES, COORDINATOR, MAX_IMAGES, type OpId, type OpPolicy, type MemoryDoc, type RoleStatus, type Snapshot, type Thread, type ThreadNote, type TimelineEvent, type VisualProposal } from "../shared.ts";
import { Access } from "./access.ts";
import type { Agents } from "./agents.ts";
import { ensureArtDirection, oldVersions, readArtDirection, readOldVersion, saveArtDirection } from "./art-direction.ts";
import { Chat } from "./chat.ts";
import { DATA, PORT, WEB, WORKSPACE } from "./config.ts";
import { BadAction } from "./errors.ts";
import { Backups } from "./backup.ts";
import { Flow } from "./flow.ts";
import { heicToJpeg, isHeic, isImage, saveUpload } from "./images.ts";
import { History } from "./import.ts";
import { Ledger } from "./ledger.ts";
import { type Hit as MemoryHit, Library } from "./library.ts";
import { takeLock } from "./lock.ts";
import { sendMedia } from "./media.ts";
import { writeNotes } from "./memory.ts";
import { openSource, Pictures, show } from "./pictures.ts";
import { keyOf, Recall } from "./recall.ts";
import type { Roles } from "./roles.ts";
import { Runner } from "./runner.ts";
import { Store } from "./store.ts";
import { backfill, roomOf, seen, teamOf } from "./team.ts";
import { dismiss, propose, proposals } from "./writeback.ts";

const Images = z.array(z.string().refine(isImage)).max(MAX_IMAGES).default([]);
const Id = z.string().min(1).max(100);
const Note = z.string().max(20_000);
const Body = {
  send: z.object({ threadId: Id.nullable(), to: Id, text: Note, images: Images }),
  adopt: z.object({ from: z.enum(["codex", "claude"]), chatId: Id }),
  thread: z.object({ title: z.string().trim().min(1).max(80), topic: z.string().trim().max(40).nullable(), pinned: z.boolean(), archived: z.boolean(), deleted: z.boolean() }).partial(),
  event: z.object({ eventId: z.number().int() }),
  edit: z.object({ eventId: z.number().int(), text: Note }),
  ref: z.object({ eventId: z.number().int(), src: z.string().min(1).max(4_000) }),
  folder: z.object({ eventId: z.number().int(), src: z.string().min(1).max(4_000), folder: z.string().min(2).max(2_000) }),
  url: z.object({ url: z.string().min(8).max(4_000) }),
  what: z.object({ what: z.string().min(1).max(2_000) }),
  shown: z.object({ image: z.string().refine(isImage).optional(), taskId: Id.optional(), artifactId: Id.optional() }),
  draft: z.object({ id: z.string().max(100), text: Note, images: Images }),
  version: z.object({ version: z.number().int() }),
  accept: z.object({ kind: z.enum(["full", "partial"]) }),
  revise: z.object({ note: Note, who: Id.default("auto"), images: Images }),
  next: z.object({ note: Note.default(""), images: Images }),
  archive: z.object({ on: z.boolean() }),
  attest: z.object({ criterion: Id, status: z.enum(["pass", "fail", "untested"]), note: Note.default("") }),
  pause: z.object({ on: z.boolean() }),
  decide: z.object({
    hash: Id, allow: z.boolean(), note: z.string().max(5_000).optional(),
    folder: z.object({ path: z.string().min(2).max(2_000), term: z.enum(["once", "task", "session", "always"]), everyone: z.boolean().default(false) }).optional(),
    run: z.enum(["once", "task", "project"]).optional(),
  }),
  trust: z.object({
    path: z.string().min(2).max(2_000), level: z.enum(["read", "create", "write", "ask", "none"] satisfies AccessLevel[]), term: z.enum(["once", "task", "session", "always"] satisfies AccessTerm[]),
    deep: z.boolean().default(true), roles: z.array(Id).max(30).nullable().default(null), taskId: Id.nullable().default(null),
  }),
  policy: z.object({ op: z.enum(["inspect", "checksum", "backup", "python", "luau", "node", "media", "report"] satisfies OpId[]), policy: z.enum(["off", "ask", "task", "project"] satisfies OpPolicy[]) }),
  choose: z.object({ eventId: z.number().int(), what: z.enum(["note", "scope", "task", "pause", "stop", "resume", "talk"]) }),
  evidence: z.object({ stage: Id, note: Note, images: Images }),
  reassign: z.object({ stage: Id, role: Id }),
  recover: z.object({ rounds: z.number().int().min(0).max(10), allowRun: z.array(Id).max(20), reason: z.string().trim().min(3).max(500) }),
  backup: z.object({ paths: z.array(z.string().min(1).max(2_000)).min(1).max(200), label: z.string().max(120).default("Backup dari owner"), big: z.boolean().default(false) }),
  restore: z.object({ how: z.enum(["copy", "place"]) }),
  stopChat: z.object({ threadId: Id.optional() }),
  reconcile: z.object({ happened: z.boolean() }),
  decision: z.object({ threadId: Id.nullable(), text: z.string().trim().min(1).max(2_000), project: z.boolean(), source: z.string().max(200), topic: z.string().trim().max(40).nullable().optional(), replaces: Id.nullable().optional(), reason: z.string().max(500).nullable().optional() }),
  doc: z.object({ doc: z.number().int(), on: z.boolean().default(true), threadId: Id.optional() }),
  resolve: z.object({ id: Id, choice: z.string().trim().min(1).max(600) }),
  chats: z.object({ chats: z.array(z.object({ via: z.enum(["codex", "claude"]), id: Id })).min(1).max(20) }),
  status: z.object({ status: z.enum(["locked", "released"]) }),
  proposal: z.object({ text: z.string().trim().min(1).max(60_000), from: z.string().max(80), reason: z.string().max(300) }),
  accepted: z.object({ accept: z.boolean(), at: z.number() }),
  project: z.object({ name: z.string().trim().min(1).max(60) }),
};

async function body(req: IncomingMessage): Promise<unknown> {
  // Wajib JSON: form dari situs lain nggak bisa ngirim tipe ini tanpa CORS.
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new BadAction("Harus JSON.");
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new BadAction("Teksnya kepanjangan.");
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw new BadAction("JSON-nya rusak.");
  }
}

async function bytes(req: IncomingMessage, max: number): Promise<Buffer> {
  // Tipe image/* juga nggak bisa dikirim form dari situs lain.
  if (!req.headers["content-type"]?.startsWith("image/")) throw new BadAction("Cuma bisa gambar.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max * 1024 * 1024) throw new BadAction(`Gambarnya kegedean. Maksimal ${max} MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function upload(req: IncomingMessage): Promise<string> {
  const name = saveUpload(await bytes(req, 15));
  if (!name) throw new BadAction("Gambarnya harus PNG, JPG, atau WebP.");
  return name;
}

const json = (res: ServerResponse, status: number, data: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
};

function file(res: ServerResponse, base: string, path: string) {
  const full = resolve(base, `.${path}`);
  if (!full.startsWith(base + sep) || !existsSync(full)) return json(res, 404, { error: "Nggak ketemu." });
  res.writeHead(200, {
    "content-type": MIME[extname(full)] ?? "application/octet-stream",
    "x-content-type-options": "nosniff",
  });
  createReadStream(full).pipe(res);
}


/** Nyalain server dengan agen yang dikasih. Mode simulasi pakai jalur yang sama, cuma agennya yang beda. */
export function start({ roles, build, simulation = false, onStop }: { roles: Roles; build: () => Agents; simulation?: boolean; onStop: () => void }) {
  const unlock = takeLock(`${DATA}/duo.lock`);
  process.on("exit", unlock);
  const store = new Store(`${DATA}/duo.db`);
  store.migrate();
  store.recover();
  const sources = () => library.sources().map((s) => ({ label: s.label, path: s.path, vault: s.kind === "vault" }));
  const access: Access = new Access(store, { changed: () => changed(), sources, moved: () => void library.refresh() });
  const backups = new Backups(store, access, () => changed());
  const runner = new Runner(store, access, backups, () => changed());
  runner.recover();
  // Chat peran yang baru dibuat nggak mulai dengan badge dari riwayat lama.
  if (backfill(store, roles.all())) for (const r of roles.all()) store.set(`seen:${roomOf(r.id)}`, store.lastEvent());
  for (const t of store.threads()) if (store.get(`seen:${t.id}`) === undefined) store.set(`seen:${t.id}`, store.lastEvent());
  ensureArtDirection();
  const agents = build();
  const clients = new Set<ServerResponse>();
  const library: Library = new Library(store, () => changed(), undefined, undefined, (path) => access.memoryOk(path));
  const recall = new Recall(store, library);
  const history = new History(agents.workers, library);
  const push = (type: string, data: unknown) => {
    for (const c of clients) c.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const snapshot = (): Snapshot => ({
    project: store.get<string>("project") ?? "Proyek game",
    simulation,
    roles: withStatus(),
    roleError: roles.error,
    threads: store.threads(),
    trash: store.everyThread().filter((t) => t.deletedAt),
    folders: pictures.folders(),
    hosts: pictures.hosts(),
    tasks: store.tasks(),
    actions: store.openActions(),
    decisions: store.decisions(),
    visual: { text: readArtDirection(), proposal: store.get<VisualProposal | null>("visual:proposal") ?? null },
    ...flow.state(),
    ...chat.state(),
    main: chat.main(),
    team: team(),
    unread: Object.fromEntries(store.threads().map((t) => [t.id, t.role ? store.unread({ room: t.role }, seen(store, t.id)) : store.unread({ thread: t.id }, seen(store, t.id))])),
    access: access.view(),
    runner: runner.view(roles.all()),
    runs: store.runs(undefined, 60).map(({ stdout: _o, stderr: _e, ...r }) => r),
    backups: store.backups().map(({ files: _f, ...b }) => b),
    memory: { ...library.status(), conflicts: recall.conflicts(), excluded: recall.excluded(), proposals: proposals(store).filter((p) => p.status === "open").length },
  });

  const withStatus = () => roles.all().map((r) => ({
    ...r,
    status: !r.via
      ? { state: "unavailable" as const, note: "Belum punya konektor.", at: null }
      : (store.get<RoleStatus>(`role:${r.id}`) ?? { state: "unknown" as const, note: "", at: null }),
  }));
  const team = () => teamOf(store, withStatus(), { run: flow.state().run, chats: chat.state().chats, queue: flow.state().queue, activeTaskId: flow.state().activeTaskId, actions: store.openActions() });

  // Banyak perubahan bisa datang barengan. Cukup kirim kondisi terakhirnya.
  let queued = false;
  const changed = () => {
    if (queued) return;
    queued = true;
    setImmediate(() => {
      queued = false;
      if (clients.size) push("state", snapshot());
    });
  };
  const pictures = new Pictures(store, changed);
  const event = (e: TimelineEvent) => {
    push("event", e);
    if (e.kind === "message") pictures.capture(e.id, e.text);
  };
  const ledger = new Ledger(store, { changed, log: (taskId, lane, kind, text) => event(store.addEvent({ taskId, lane, kind, text })), asked: (a) => flow.asked(a) }, access);
  const flow: Flow = new Flow(store, agents, roles, ledger, { changed, event, saved: writeNotes, accepted: (t) => propose(store, library, t) }, recall, access, backups, runner);
  const chat = new Chat(store, agents, roles, flow, { changed, event, partial: (p) => push("partial", p) }, recall, access, () => team());
  chat.rooms();
  flow.recover(ledger.recover());
  chat.recover();

  const patchThread = (id: string, { deleted, ...patch }: Partial<Thread> & { deleted?: boolean }) => {
    const t = store.thread(id);
    if (!t) throw new BadAction("Obrolannya nggak ketemu.");
    if (t.role) throw new BadAction("Chat peran selalu ada, jadi nggak bisa diubah atau dihapus.");
    store.saveThread({ ...t, ...patch, ...(deleted !== undefined && { deletedAt: deleted ? Date.now() : null }), autoTitle: patch.title || patch.topic !== undefined ? false : t.autoTitle });
  };
  const eventIn = (threadId: string, eventId: number) => {
    const e = store.event(eventId);
    if (e?.taskId !== threadId) throw new BadAction("Pesannya nggak ketemu.");
    return e;
  };
  const docOf = (id: number) => {
    const d = library.doc(id);
    if (!d) throw new BadAction("Dokumennya udah nggak ada di index.");
    return d;
  };
  const brief = (d: Pick<MemoryHit, "id" | "kind" | "source" | "title" | "path" | "state">, date: number): MemoryDoc => ({
    id: d.id, kind: d.kind, source: d.source, title: d.title, path: d.path, date, state: d.state, excluded: recall.excluded().includes(keyOf(d)),
  });

  function memory(what: string | undefined, query: URLSearchParams): unknown {
    const id = Number(query.get("id"));
    if (what === "section") {
      const name = query.get("name") ?? "";
      if (name === "decisions" || name === "history" || name === "issues") return { docs: [], facts: library.facts({ decisions: "decision", history: "milestone", issues: "todo" }[name], null) };
      if (!CATEGORIES.some((c) => c.id === name)) return;
      return { docs: library.docs(name).map((r) => brief(r.doc, r.date)), facts: library.facts("milestone", name, 6) };
    }
    if (what === "doc") {
      const d = docOf(id);
      return { doc: brief(d, d.mtime), parts: library.chunksOf(id), related: library.related(id), canOpen: library.file(id) !== null };
    }
    if (what === "search") {
      const words = (query.get("q") ?? "").match(/[\p{L}\d.]+/gu)?.slice(0, 8) ?? [];
      const seen = new Set<number>();
      return library.match(words.map((w) => `"${w}"*`).join(" AND "), 120).filter((h) => !seen.has(h.id) && seen.add(h.id)).slice(0, 40).map((h) => ({ ...brief(h, h.date), heading: h.heading, snippet: h.text.slice(0, 220) }));
    }
    if (what === "context") {
      const thread = query.get("thread") ?? "";
      const pins = recall.pinned(thread).flatMap((k) => library.byKey(k) ?? []).map((d) => brief(d, d.mtime));
      return { packs: recall.packs(thread), pins, note: store.get<ThreadNote>(`note:${thread}`) ?? null };
    }
    if (what === "proposals") return proposals(store).filter((p) => p.status === "open").reverse();
    if (what === "history") return history.list(Number(query.get("from")) || 0, Number(query.get("to")) || Date.now());
  }

  async function changeMemory(what: string | undefined, data: unknown): Promise<unknown> {
    const ok = { ok: true };
    if (what === "refresh") return void library.refresh(), ok;
    if (what === "resolve") {
      const { id, choice } = Body.resolve.parse(data);
      return recall.resolve(id, choice), changed(), ok;
    }
    if (what === "dismiss") return dismiss(store, Body.resolve.shape.id.parse((data as { id?: unknown }).id)), changed(), ok;
    if (what === "preview") return Promise.all(Body.chats.parse(data).chats.map(async (c) => {
      try {
        return await history.preview(c.via, c.id);
      } catch (e) {
        return { ...c, error: e instanceof Error ? e.message : String(e) };
      }
    }));
    if (what === "import") return Body.chats.parse(data).chats.map((c) => ({ ...c, ...(history.add(c.via, c.id) ?? { added: 0, same: 0 }) }));
    if (!["open", "pin", "exclude", "fetch", "unimport"].includes(what ?? "")) return;
    const { doc, on, threadId } = Body.doc.parse(data);
    const d = docOf(doc);
    if (what === "exclude") return recall.setExcluded(keyOf(d), on), changed(), ok;
    if (what === "pin" && threadId) return recall.setPinned(threadId, keyOf(d), on), changed(), ok;
    if (what === "fetch") {
      if (!(await library.fetch([doc], 30_000)).length) throw new BadAction("Belum keunduh dari iCloud. Coba lagi sebentar.");
      return ok;
    }
    if (what === "unimport") return library.dropImport(doc), changed(), ok;
    if (what === "open") {
      const at = library.file(doc);
      if (!at || !existsSync(at.path)) throw new BadAction("File aslinya nggak ketemu.");
      return openSource(at.path, at.vault), ok;
    }
  }

  const checkRoles = () =>
    Promise.all(roles.all().map(async (r) => {
      if (!r.via) return;
      store.set(`role:${r.id}`, { ...(await agents.workers[r.via].status(r)), at: Date.now() });
      changed();
    }));

  /** Balikin undefined kalau alamatnya nggak dikenal. */
  async function get(parts: string[], query: URLSearchParams): Promise<unknown> {
    const [kind, id, action] = parts;
    if (kind === "state") return snapshot();
    if (kind === "old-chats" && (id === "codex" || id === "claude")) return chat.oldChats(id);
    if (kind === "threads" && id && action === "events") {
      const role = store.thread(id)?.role;
      return role ? store.room(role, id, 600, Number(query.get("before")) || undefined) : store.events(id);
    }
    if (kind === "threads" && id && action === "coordination") return store.coordination(id);
    if (kind === "tasks" && id && action === "events") return store.events(id);
    if (kind === "tasks" && id && action === "recovery") return flow.recovery(id);
    if (kind === "tasks" && id && action === "heritage") return flow.heritage(id);
    if (kind === "tasks" && id && action === "runs") return store.runs(id, 200);
    if (kind === "tasks" && id && action === "backups") return store.backups(id);
    if (kind === "runs" && id) return store.runOf(id);
    if (kind === "actions" && id) return store.actions().find((a) => a.id === id);
    if (kind === "backups" && id && action === "preview") return backups.preview(id);
    if (kind === "access" && id === "log") return store.accessLog(Number(query.get("limit")) || 80);
    if (kind === "tasks" && id && action === "actions") return store.actions(id);
    if (kind === "tasks" && id && action === "handoffs") return handoffs(id);
    if (kind === "visual" && id === "versions") return oldVersions();
    if (kind === "visual" && id === "version") return { text: readOldVersion(query.get("name") ?? "") };
    if (kind === "picture") return pictures.state(Number(id), query.get("src") ?? "");
    if (kind === "drafts") return store.get("drafts") ?? {};
    if (kind === "memory") return memory(id, query);
    if (kind === "search") return search(store, query.get("q") ?? "");
  }

  async function post(parts: string[], data: unknown): Promise<unknown> {
    const [kind, id, action] = parts;
    const ok = { ok: true };
    if (kind === "memory") return changeMemory(id, data);
    if (kind === "chat" && id === "send") {
      const { threadId, to, text, images } = Body.send.parse(data);
      return { threadId: chat.send(threadId, to, text, images).threadId };
    }
    if (kind === "chat" && id === "stop") return chat.stop(Body.stopChat.parse(data).threadId), ok;
    if (kind === "access" && id === "add") return access.add(Body.trust.parse(data)), ok;
    if (kind === "access" && id === "check") return runner.probe();
    if (kind === "access" && id && action) {
      if (action === "change") return access.change(id, Body.trust.omit({ path: true }).partial().parse(data)), ok;
      if (action === "revoke") return access.revoke(id), ok;
      if (action === "remove") return access.remove(id), ok;
      const row = access.view().rows.find((r) => r.id === id);
      if (!row) throw new BadAction("Folder itu udah nggak ada di daftar.");
      if (action === "test") return access.probe(row.path);
      if (action === "show") return show(row.path), ok;
    }
    if (kind === "runner" && id === "policy") {
      const { op, policy } = Body.policy.parse(data);
      return runner.setPolicy(op, policy), ok;
    }
    if (kind === "runner" && id && action === "revoke") return runner.revoke(id), ok;
    if (kind === "backups" && id) {
      if (action === "verify") return await backups.verify(id), ok;
      if (action === "restore") return backups.restore(id, Body.restore.parse(data).how);
      if (action === "remove") return await backups.remove(id), ok;
    }
    if (kind === "chat" && id === "adopt") {
      const { from, chatId } = Body.adopt.parse(data);
      return { threadId: await chat.adopt(from, chatId) };
    }
    if (kind === "threads" && id) {
      if (action === "seen") return store.set(`seen:${id}`, store.lastEvent()), changed(), ok;
      if (action === "choose") {
        const { eventId, what } = Body.choose.parse(data);
        return chat.choose(id, eventId, what), ok;
      }
      if (action === "main") {
        const t = store.thread(id);
        if (!t || t.role || t.deletedAt) throw new BadAction("Obrolan itu nggak bisa jadi yang utama.");
        return store.set("main", id), changed(), ok;
      }
      if (action === "retry") return void chat.retry(id), ok;
      if (action === "edit") {
        const { eventId, text } = Body.edit.parse(data);
        return { threadId: chat.edit(id, eventId, text).threadId };
      }
      if (action === "branch") return { threadId: chat.branch(id, Body.event.parse(data).eventId) };
      if (action === "task") {
        const e = eventIn(id, Body.event.parse(data).eventId);
        return flow.create(id, e.kind === "proposal" ? JSON.parse(e.text).request : e.text, chat.imagesOf(id, e.id));
      }
      if (!action) return patchThread(id, Body.thread.parse(data)), changed(), ok;
    }
    if (kind === "tasks" && id) {
      if (action === "approve") return flow.approveBrief(id, Body.version.parse(data).version), ok;
      if (action === "accept") return flow.accept(id, Body.accept.parse(data).kind), ok;
      if (action === "revise") {
        const { note, who, images } = Body.revise.parse(data);
        return flow.revise(id, note, who, images), ok;
      }
      if (action === "continue") {
        const { note, images } = Body.next.parse(data);
        const { task, made } = await flow.continueAs(id, note, images);
        return { id: task.id, threadId: task.threadId, made };
      }
      if (action === "archive") return flow.archive(id, Body.archive.parse(data).on), ok;
      if (action === "recheck") return flow.recheck(id);
      if (action === "check") {
        const { criterion, status, note } = Body.attest.parse(data);
        return flow.attest(id, criterion, status, note), ok;
      }
      if (action === "pause") return flow.pause(id, Body.pause.parse(data).on), ok;
      if (action === "stop") return flow.stop(id), ok;
      if (action === "evidence") {
        const { stage, note, images } = Body.evidence.parse(data);
        return flow.evidence(id, stage, note, images), ok;
      }
      if (action === "reassign") {
        const { stage, role } = Body.reassign.parse(data);
        return flow.reassign(id, stage, role), ok;
      }
      if (action === "recover") {
        const { rounds, allowRun, reason } = Body.recover.parse(data);
        return flow.recoverBudget(id, rounds, allowRun, reason), ok;
      }
      if (action === "estimate" || action === "backup") {
        const { paths, label, big } = Body.backup.parse(data);
        const t = store.task(id);
        if (!t) throw new BadAction("Task-nya nggak ketemu.");
        for (const p of paths) {
          const v = access.check({ role: COORDINATOR, can: [], op: "read", path: resolve(WORKSPACE, p), taskId: id });
          if (v.verdict !== "allow") throw new BadAction(`${p}: ${v.why}`);
        }
        const full = paths.map((p) => resolve(WORKSPACE, p));
        if (action === "backup") return backups.create(t, "", full, label, { big });
        const { files, size, free } = await backups.estimate(full);
        return { files: files.length, size, free };
      }
      if (action === "cancel") return flow.cancel(id), ok;
      if (action === "resume") return flow.resume(id), ok;
    }
    if (kind === "actions" && id) {
      if (action === "decide") {
        const { hash, allow, note, folder, run } = Body.decide.parse(data);
        await flow.decide(id, hash, allow, note, { folder, run });
        return ok;
      }
      if (action === "reconcile") return flow.reconcile(id, Body.reconcile.parse(data).happened), changed(), ok;
    }
    if (kind === "decisions" && !id) {
      const { threadId, ...d } = Body.decision.parse(data);
      return flow.lock(threadId, d), changed(), ok;
    }
    if (kind === "decisions" && id) {
      flow.settle(id, Body.status.parse(data).status);
      return changed(), ok;
    }
    if (kind === "visual" && id === "propose") {
      store.set("visual:proposal", { ...Body.proposal.parse(data), at: Date.now() } satisfies VisualProposal);
      return changed(), ok;
    }
    if (kind === "visual" && id === "decide") {
      const { accept, at } = Body.accepted.parse(data);
      const p = store.get<VisualProposal | null>("visual:proposal");
      if (!p || p.at !== at) throw new BadAction("Usulannya udah berubah. Cek lagi yang terbaru.");
      if (accept) saveArtDirection(p.text);
      store.set("visual:proposal", null);
      return changed(), ok;
    }
    if (kind === "drafts") {
      const { id: to, ...draft } = Body.draft.parse(data);
      const { [to]: _, ...rest } = store.get<Record<string, unknown>>("drafts") ?? {};
      return store.set("drafts", draft.text || draft.images.length ? { ...rest, [to]: draft } : rest), ok;
    }
    if (kind === "pictures" && id === "folder") {
      const { eventId, src, folder } = Body.folder.parse(data);
      return await pictures.allow(eventId, src, folder), ok;
    }
    if (kind === "pictures" && id === "host") {
      const { eventId, src } = Body.ref.parse(data);
      return pictures.allowHost(eventId, src), ok;
    }
    if (kind === "pictures" && id === "revoke") return pictures.revoke(Body.what.parse(data).what), ok;
    if (kind === "reveal" && id === "ref") {
      const { eventId, src } = Body.ref.parse(data);
      return await pictures.reveal(eventId, src), ok;
    }
    if (kind === "reveal") {
      const { image, taskId, artifactId } = Body.shown.parse(data);
      const name = taskId && store.task(taskId)?.artifacts.find((a) => a.id === artifactId)?.name;
      const path = image ? `${DATA}/images/${image}` : name ? resolve(WORKSPACE, name) : "";
      if (!path || !existsSync(path)) throw new BadAction("File aslinya udah nggak ada.");
      return show(path), ok;
    }
    if (kind === "roles" && id === "check") return await checkRoles(), ok;
    if (kind === "project") return store.set("project", Body.project.parse(data).name), changed(), ok;
  }

  const hosts = new Set<string>();
  const server = createServer(async (req, res) => {
    try {
      // App ini bisa nyuruh AI ngubah file, jadi cuma halaman lokalnya sendiri yang boleh manggil.
      const origin = req.headers.origin;
      if (!hosts.has(req.headers.host ?? "") || (origin && !hosts.has(origin.replace("http://", "")))) return json(res, 403, { error: "Ditolak." });
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = decodeURIComponent(url.pathname);
      const [, api, ...parts] = path.split("/");

      if (req.method === "GET") {
        if (path === "/api/stream") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          clients.add(res);
          req.on("close", () => clients.delete(res));
          res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
          return;
        }
        if (api === "api") {
          const out = await get(parts, url.searchParams);
          return out === undefined ? json(res, 404, { error: "Nggak ketemu." }) : json(res, 200, out);
        }
        if (api === "images") return file(res, `${DATA}/images`, `/${parts[0]}`);
        if (api === "media") return sendMedia(req, res, parts[0] ?? "") || json(res, 404, { error: "Media-nya nggak ketemu." });
        return file(res, WEB, path === "/" ? "/index.html" : path);
      }
      if (req.method === "POST" && api === "api") {
        if (parts[0] === "images" && parts[1] === "heic") {
          const raw = await bytes(req, 40);
          if (!isHeic(raw)) throw new BadAction("Isinya bukan foto HEIC.");
          return res.writeHead(200, { "content-type": "image/jpeg" }).end(await heicToJpeg(raw));
        }
        if (parts[0] === "images" && parts[1] === "url") {
          const { url: from } = Body.url.parse(await body(req));
          return res.writeHead(200, { "content-type": "application/octet-stream", "x-content-type-options": "nosniff" }).end(await pictures.grab(from));
        }
        if (parts[0] === "images") return json(res, 200, { name: await upload(req) });
        const out = await post(parts, await body(req));
        return out === undefined ? json(res, 404, { error: "Nggak ketemu." }) : json(res, 200, out);
      }
      json(res, 404, { error: "Nggak ketemu." });
    } catch (e) {
      const known = e instanceof BadAction || e instanceof z.ZodError;
      if (!known) console.error(e);
      if (!res.headersSent) json(res, known ? 400 : 500, { error: e instanceof BadAction ? e.message : "Permintaannya gagal diproses." });
    }
  });

  server.listen(PORT, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    hosts.add(`localhost:${port}`).add(`127.0.0.1:${port}`);
    library.start();
    void runner.probe();
    for (const r of access.rules()) if (r.level !== "none") void access.probe(r.path);
    console.log(`Duo Studio jalan di http://localhost:${port}${simulation ? " (simulasi)" : ""}`);
    process.send?.({ port });
  });

  // "disconnect" muncul kalau app desktop-nya mati duluan.
  for (const sig of ["SIGINT", "SIGTERM", "disconnect"] as const) {
    process.on(sig, () => {
      flow.shutdown();
      chat.shutdown();
      onStop();
      process.exit(0);
    });
  }
}

/** Paket serah terima yang pernah dikirim, persis isinya. */
function handoffs(taskId: string): { name: string; text: string }[] {
  if (!/^[0-9a-f]{8}$/.test(taskId)) return [];
  const dir = `${WORKSPACE}/tasks/${taskId}/serah-terima`;
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".md")).sort().map((name) => ({ name, text: readFileSync(`${dir}/${name}`, "utf8") }));
}

export interface Hit {
  threadId: string;
  title: string;
  topic: string | null;
  archived: boolean;
  /** Potongan isi yang cocok. */
  snippet: string | null;
}

/** Cari di judul, topik, isi pesan, nama task, id task, dan nama aset. */
export function search(store: Store, raw: string): Hit[] {
  const q = raw.trim().toLowerCase();
  const threads = store.threads();
  const out = new Map<string, Hit>();
  const add = (id: string, snippet: string | null) => {
    const t = threads.find((x) => x.id === id);
    if (t && !out.has(id)) out.set(id, { threadId: id, title: t.title, topic: t.topic, archived: t.archived, snippet });
  };
  for (const t of threads) if (!q || `${t.title} ${t.topic ?? ""}`.toLowerCase().includes(q)) add(t.id, null);
  if (!q) return [...out.values()].slice(0, 40);
  const tasks = store.tasks();
  for (const t of tasks) {
    if (`${t.title} ${t.id}`.toLowerCase().includes(q)) add(t.threadId, `Task ${t.id}: ${t.title}`);
    const a = t.artifacts.find((x) => x.name.toLowerCase().includes(q));
    if (a) add(t.threadId, `Aset: ${a.name}`);
  }
  for (const e of store.search(q)) {
    const at = e.text.toLowerCase().indexOf(q);
    const part = e.text.slice(Math.max(0, at - 40), at + 80).replace(/\s+/g, " ");
    add(tasks.find((t) => t.id === e.taskId)?.threadId ?? e.taskId, `${at > 40 ? "…" : ""}${part}`);
  }
  return [...out.values()].slice(0, 40);
}
