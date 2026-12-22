import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { type Action, type Decision, interrupted, LEGACY_CHAT, RUNNING, type Task, type Thread, type TimelineEvent } from "../shared.ts";
import { upgradeTask } from "./upgrade.ts";

const EVENT = "SELECT id, task_id AS taskId, lane, kind, text, at FROM events";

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
    `);
  }

  /** Pindahin data versi lama ke bentuk baru. Cuma nambah, nggak ada yang dihapus. */
  migrate() {
    const events = (id: string) => this.db.prepare(`${EVENT} WHERE task_id = ? ORDER BY id`).all(id) as unknown as TimelineEvent[];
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
    return this.db.prepare(`${EVENT} WHERE id = ?`).get(id) as unknown as TimelineEvent | undefined;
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

  addEvent(e: Omit<TimelineEvent, "id" | "at">, at = Date.now()): TimelineEvent {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO events (task_id, lane, kind, text, at) VALUES (?, ?, ?, ?, ?)")
      .run(e.taskId, e.lane, e.kind, e.text, at);
    return { ...e, at, id: Number(lastInsertRowid) };
  }

  events(taskId: string): TimelineEvent[] {
    return this.db.prepare(`${EVENT} WHERE task_id = ? ORDER BY id`).all(taskId) as unknown as TimelineEvent[];
  }

  /** Cari di isi pesan. Tanda % dan _ dianggap huruf biasa. */
  search(words: string): TimelineEvent[] {
    const like = `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db
      .prepare(`${EVENT} WHERE kind IN ('message', 'internal') AND text LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 60`)
      .all(like) as unknown as TimelineEvent[];
  }
}

const blank = (id: string, title: string): Thread => ({
  id, title, topic: null, pinned: false, archived: false, autoTitle: true, createdAt: Date.now(), updatedAt: Date.now(),
});
