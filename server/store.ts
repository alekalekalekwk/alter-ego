import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { type Action, type Decision, interrupted, LEGACY_CHAT, RUNNING, type Task, type Thread, type AccessEntry, ALERT_MAIN, ALERT_ROOM, COORDINATION, type Backup, type EventMeta, type RunRecord, type TimelineEvent } from "../shared.ts";
import { upgradeTask } from "./upgrade.ts";

const EVENT = "SELECT e.id, e.task_id AS taskId, e.lane, e.kind, e.text, e.at, m.json AS meta FROM events e LEFT JOIN event_meta m ON m.event_id = e.id";
const list = (types: string[]) => types.map((t) => `'${t}'`).join(", ");
const read = (rows: unknown[]) => (rows as (Omit<TimelineEvent, "meta"> & { meta: string | null })[]).map(({ meta, ...e }): TimelineEvent => (meta ? { ...e, meta: JSON.parse(meta) } : { ...e }));

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // Tabel lama nggak diubah bentuknya, jadi cadangan dan versi lama tetap kebaca.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, created INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
        lane TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task ON events (task_id, id);
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, hash TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS actions_task ON actions (task_id);
      CREATE TABLE IF NOT EXISTS event_meta (event_id INTEGER PRIMARY KEY, room TEXT, thread TEXT, type TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS meta_room ON event_meta (room, event_id);
      CREATE INDEX IF NOT EXISTS meta_thread ON event_meta (thread, event_id);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runs_task ON runs (task_id, at);
      CREATE TABLE IF NOT EXISTS backups (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS access_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, role TEXT NOT NULL, task_id TEXT, op TEXT NOT NULL,
        path TEXT NOT NULL, verdict TEXT NOT NULL, by TEXT NOT NULL, note TEXT NOT NULL);
    `);
  }

  /** Pindahin data versi lama ke bentuk baru. Cuma nambah, nggak ada yang dihapus. */
  migrate() {
    const events = (id: string) => this.events(id);
    if (!this.thread(LEGACY_CHAT) && events(LEGACY_CHAT).length) {
      const all = events(LEGACY_CHAT);
      this.saveThread({ ...blank(LEGACY_CHAT, "Obrolan sebelum redesign"), autoTitle: false, createdAt: all[0]!.at, updatedAt: all.at(-1)!.at });
      for (const role of ["chatgpt", "claude"]) {
        const old = this.get(`chat:${role}`);
        if (old) this.set(`chat:${LEGACY_CHAT}:${role}`, old);
      }
    }
    for (const row of this.db.prepare("SELECT json FROM tasks ORDER BY created").all()) {
      const raw = JSON.parse(String(row.json));
      if (raw.threadId) continue;
      const task = upgradeTask(raw, events(raw.id));
      const thread = { ...blank(`t-${task.id}`, task.title), autoTitle: false, createdAt: task.createdAt, updatedAt: task.updatedAt };
      this.saveThread(thread);
      this.db.prepare("UPDATE tasks SET json = ? WHERE id = ?").run(JSON.stringify({ ...task, threadId: thread.id }), task.id);
      this.addEvent({ taskId: thread.id, lane: "lu", kind: "message", text: task.request }, task.createdAt);
      for (const name of task.images) this.addEvent({ taskId: thread.id, lane: "lu", kind: "image", text: name }, task.createdAt);
      this.addEvent({ taskId: thread.id, lane: "app", kind: "task", text: task.id }, task.createdAt);
    }
  }

  /** Task yang lagi jalan waktu app mati dijadiin "stopped" biar bisa dilanjutin. */
  recover() {
    for (const t of this.tasks()) {
      if (!RUNNING.includes(t.state)) continue;
      this.save({ ...t, stages: interrupted(t.stages), state: "stopped", resumeState: t.state, error: "App ditutup waktu task ini jalan." });
    }
  }

  get<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT json FROM kv WHERE key = ?").get(key);
    return row && JSON.parse(String(row.json));
  }

  set(key: string, value: unknown) {
    this.db
      .prepare("INSERT INTO kv VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET json = excluded.json")
      .run(key, JSON.stringify(value));
  }

  event(id: number): TimelineEvent | undefined {
    return read(this.db.prepare(`${EVENT} WHERE e.id = ?`).all(id))[0];
  }

  private rows<T>(sql: string, ...args: string[]): T[] {
    return this.db.prepare(sql).all(...args).map((r) => JSON.parse(String(r.json)));
  }

  tasks(): Task[] {
    return this.rows("SELECT json FROM tasks ORDER BY created DESC");
  }

  task(id: string): Task | undefined {
    return this.rows<Task>("SELECT json FROM tasks WHERE id = ?", id)[0];
  }

  save(task: Task): Task {
    const next = { ...task, updatedAt: Date.now() };
    this.db
      .prepare("INSERT INTO tasks VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json")
      .run(next.id, next.createdAt, JSON.stringify(next));
    return next;
  }

  /** Yang dihapus nggak ikut. */
  threads(): Thread[] {
    return this.everyThread().filter((t) => !t.deletedAt);
  }

  everyThread(): Thread[] {
    return this.rows<Thread>("SELECT json FROM threads").sort((a, b) => b.updatedAt - a.updatedAt);
  }

  thread(id: string): Thread | undefined {
    return this.rows<Thread>("SELECT json FROM threads WHERE id = ?", id)[0];
  }

  saveThread(t: Thread): Thread {
    this.db.prepare("INSERT INTO threads VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json").run(t.id, JSON.stringify(t));
    return t;
  }

  newThread(title: string, topic: string | null): Thread {
    return this.saveThread({ ...blank(randomUUID().slice(0, 8), title), topic });
  }

  decisions(): Decision[] {
    return this.rows<Decision>("SELECT json FROM decisions").sort((a, b) => b.at - a.at);
  }

  decision(id: string): Decision | undefined {
    return this.rows<Decision>("SELECT json FROM decisions WHERE id = ?", id)[0];
  }

  saveDecision(d: Decision): Decision {
    this.db.prepare("INSERT INTO decisions VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json").run(d.id, JSON.stringify(d));
    return d;
  }

  actions(taskId?: string): Action[] {
    const all = taskId ? this.rows<Action>("SELECT json FROM actions WHERE task_id = ?", taskId) : this.rows<Action>("SELECT json FROM actions");
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }

  openActions(): Action[] {
    return this.rows<Action>("SELECT json FROM actions WHERE status IN ('pending', 'checking', 'running', 'unknown')").sort((a, b) => a.createdAt - b.createdAt);
  }

  addAction(a: Action) {
    this.db.prepare("INSERT INTO actions VALUES (?, ?, ?, ?, ?)").run(a.id, a.taskId, a.status, a.hash, JSON.stringify(a));
  }

  /**
   * Pindah status cuma kalau status sekarang masih yang diharapkan. Ini yang bikin satu izin nggak bisa
   * kepakai dua kali walau diklik dua kali.
   */
  moveAction(id: string, from: Action["status"][], patch: Partial<Action> & Pick<Action, "status">): Action | null {
    const row = this.rows<Action>("SELECT json FROM actions WHERE id = ?", id)[0];
    if (!row || !from.includes(row.status)) return null;
    const next = { ...row, ...patch };
    const { changes } = this.db.prepare("UPDATE actions SET status = ?, json = ? WHERE id = ? AND status = ?").run(next.status, JSON.stringify(next), id, row.status);
    return changes ? next : null;
  }

  addEvent({ meta, ...e }: Omit<TimelineEvent, "id" | "at">, at = Date.now()): TimelineEvent {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO events (task_id, lane, kind, text, at) VALUES (?, ?, ?, ?, ?)")
      .run(e.taskId, e.lane, e.kind, e.text, at);
    const id = Number(lastInsertRowid);
    if (meta) this.setMeta(id, meta);
    return { ...e, at, id, ...(meta && { meta }) };
  }

  setMeta(id: number, meta: EventMeta) {
    this.db.prepare("INSERT INTO event_meta VALUES (?, ?, ?, ?, ?) ON CONFLICT (event_id) DO UPDATE SET room = excluded.room, thread = excluded.thread, type = excluded.type, json = excluded.json")
      .run(id, meta.room, meta.threadId, meta.type, JSON.stringify(meta));
  }

  patchMeta(id: number, patch: Partial<EventMeta>): TimelineEvent | undefined {
    const e = this.event(id);
    if (!e?.meta) return;
    this.setMeta(id, { ...e.meta, ...patch });
    return this.event(id);
  }

  /** Chat satu peran: obrolannya sendiri ditambah kerjaannya di semua task. Yang terbaru, urut dari lama. */
  room(role: string, threadId: string, limit = 600, before = Number.MAX_SAFE_INTEGER): TimelineEvent[] {
    return read(this.db.prepare(`${EVENT} WHERE (e.task_id = ? OR m.room = ?) AND e.id < ? ORDER BY e.id DESC LIMIT ?`).all(threadId, role, before, limit)).reverse();
  }

  /** Pesan antar-AI yang berasal dari satu obrolan, tanpa langkah teknisnya. */
  coordination(threadId: string): TimelineEvent[] {
    return read(this.db.prepare(`${EVENT} WHERE m.thread = ? AND m.type IN (${list(COORDINATION)}) ORDER BY e.id DESC LIMIT 400`).all(threadId)).reverse();
  }

  /** Kabar tim setelah event ini, buat disampaiin ke koordinator. */
  news(after: number): TimelineEvent[] {
    return read(this.db.prepare(`${EVENT} WHERE e.id > ? AND m.type IN ('result', 'blocked', 'note', 'scope') ORDER BY e.id DESC LIMIT 12`).all(after)).reverse();
  }

  /** Jumlah pesan penting yang belum dibaca. */
  unread(where: { room: string } | { thread: string }, after: number): number {
    const [column, value, types] = "room" in where ? ["room", where.room, ALERT_ROOM] : ["thread", where.thread, ALERT_MAIN];
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM event_meta WHERE ${column} = ? AND event_id > ? AND type IN (${list(types as string[])})`).get(value as string, after)!.n);
  }

  lastEvent(): number {
    return Number(this.db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM events").get()!.n);
  }

  saveRun(r: RunRecord): RunRecord {
    this.db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json").run(r.id, r.taskId, r.startedAt, JSON.stringify(r));
    return r;
  }

  runs(taskId?: string, limit = 60): RunRecord[] {
    const rows = taskId ? this.db.prepare("SELECT json FROM runs WHERE task_id = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(taskId, limit) : this.db.prepare("SELECT json FROM runs ORDER BY at DESC, rowid DESC LIMIT ?").all(limit);
    return (rows as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  runOf(id: string): RunRecord | undefined {
    const row = this.db.prepare("SELECT json FROM runs WHERE id = ?").get(id) as { json: string } | undefined;
    return row && JSON.parse(row.json);
  }

  saveBackup(b: Backup): Backup {
    this.db.prepare("INSERT INTO backups VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json").run(b.id, b.taskId, b.at, JSON.stringify(b));
    return b;
  }

  backups(taskId?: string): Backup[] {
    const rows = taskId ? this.db.prepare("SELECT json FROM backups WHERE task_id = ? ORDER BY at DESC").all(taskId) : this.db.prepare("SELECT json FROM backups ORDER BY at DESC").all();
    return (rows as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  dropBackup(id: string) {
    this.db.prepare("DELETE FROM backups WHERE id = ?").run(id);
  }

  /** File yang pernah ditulis worker di task ini. */
  written(taskId: string): string[] {
    return (this.db.prepare("SELECT DISTINCT path FROM access_log WHERE task_id = ? AND op = 'write' AND verdict = 'allow'").all(taskId) as { path: string }[]).map((r) => r.path);
  }

  /** Jejak izin. Cuma path dan keputusannya, isi file nggak pernah dicatat. */
  addAccess(e: Omit<AccessEntry, "id" | "at">) {
    const { lastInsertRowid } = this.db.prepare("INSERT INTO access_log (at, role, task_id, op, path, verdict, by, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(Date.now(), e.role, e.taskId, e.op, e.path, e.verdict, e.by, e.note.slice(0, 400));
    if (Number(lastInsertRowid) % 500 === 0) this.db.prepare("DELETE FROM access_log WHERE id < ?").run(Number(lastInsertRowid) - 5_000);
  }

  accessLog(limit = 80): AccessEntry[] {
    return this.db.prepare("SELECT id, at, role, task_id AS taskId, op, path, verdict, by, note FROM access_log ORDER BY id DESC LIMIT ?").all(limit) as unknown as AccessEntry[];
  }

  events(taskId: string): TimelineEvent[] {
    return read(this.db.prepare(`${EVENT} WHERE e.task_id = ? ORDER BY e.id`).all(taskId));
  }

  /** Cari di isi pesan. Tanda % dan _ dianggap huruf biasa. */
  search(words: string): TimelineEvent[] {
    const like = `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return read(this.db
      .prepare(`${EVENT} WHERE e.kind IN ('message', 'internal') AND e.text LIKE ? ESCAPE '\\' ORDER BY e.id DESC LIMIT 60`)
      .all(like));
  }
}

const blank = (id: string, title: string): Thread => ({
  id, title, topic: null, pinned: false, archived: false, autoTitle: true, createdAt: Date.now(), updatedAt: Date.now(),
});
