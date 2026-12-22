import { DatabaseSync } from "node:sqlite";
import { RUNNING, type Task, type TimelineEvent } from "../shared.ts";

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, created INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
        lane TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task ON events (task_id, id);
    `);
  }

  /** Task yang lagi jalan waktu app mati dijadiin "stopped" biar bisa dilanjutin. */
  recover() {
    for (const t of this.tasks()) {
      if (RUNNING.includes(t.state)) {
        this.save({ ...t, state: "stopped", resumeState: t.state, error: "App ditutup waktu task ini jalan." });
      }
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
    return this.db
      .prepare("SELECT id, task_id AS taskId, lane, kind, text, at FROM events WHERE id = ?")
      .get(id) as unknown as TimelineEvent | undefined;
  }

  tasks(): Task[] {
    return this.db.prepare("SELECT json FROM tasks ORDER BY created DESC").all().map((r) => JSON.parse(String(r.json)));
  }

  task(id: string): Task | undefined {
    const row = this.db.prepare("SELECT json FROM tasks WHERE id = ?").get(id);
    return row && JSON.parse(String(row.json));
  }

  save(task: Task): Task {
    const next = { ...task, updatedAt: Date.now() };
    this.db
      .prepare("INSERT INTO tasks VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json")
      .run(next.id, next.createdAt, JSON.stringify(next));
    return next;
  }

  addEvent(e: Omit<TimelineEvent, "id" | "at">): TimelineEvent {
    const at = Date.now();
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO events (task_id, lane, kind, text, at) VALUES (?, ?, ?, ?, ?)")
      .run(e.taskId, e.lane, e.kind, e.text, at);
    return { ...e, at, id: Number(lastInsertRowid) };
  }

  events(taskId: string): TimelineEvent[] {
    return this.db
      .prepare("SELECT id, task_id AS taskId, lane, kind, text, at FROM events WHERE task_id = ? ORDER BY id")
      .all(taskId) as unknown as TimelineEvent[];
  }
}
