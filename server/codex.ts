import { type ChildProcess, spawn } from "node:child_process";
import { WORKSPACE, agentEnv } from "./config.ts";
import { readLines } from "./lines.ts";

const MAX_MESSAGE = 200 * 1024 * 1024;

export type Json = any; // Pesan JSON-RPC; bentuknya ngikut `codex app-server generate-ts`.

/** Klien JSON-RPC buat `codex app-server`. */
export class CodexServer {
  private proc: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private listeners = new Set<(method: string, params: Json) => void>();
  /** Penentu izin tool MCP per thread. Tanpa ini, semua permintaan ditolak. */
  private gates = new Map<string, (server: string, meta: Json) => Promise<boolean>>();
  private exitListeners = new Set<(e: Error) => void>();

  start(): Promise<void> {
    this.ready ??= this.launch().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  private async launch() {
    const proc = spawn("codex", ["app-server"], { cwd: WORKSPACE, env: agentEnv(), stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    let stderr = "";
    proc.stderr!.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
    proc.stdin!.on("error", () => {}); // exit handler di bawah yang ngelaporin
    const down = (why: string) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = null;
      const err = new Error(`Codex berhenti: ${why}${stderr ? `\n${stderr.trim()}` : ""}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      for (const fn of [...this.exitListeners]) fn(err);
    };
    proc.on("error", (e) => down(e.message));
    proc.on("exit", (code) => down(`kode ${code}`));
    const receive = (line: string) => {
      try {
        this.receive(JSON.parse(line));
      } catch (e) {
        console.error("Pesan Codex nggak kebaca:", e);
      }
    };
    readLines(proc.stdout!, MAX_MESSAGE, receive, () => {
      down("isi chat-nya kegedean buat dibaca");
      proc.kill();
    });
    await this.send("initialize", {
      clientInfo: { name: "duo_studio", title: "Duo Studio", version: "0.1.0" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    this.write({ method: "initialized" });
  }

  private write(msg: Json) {
    this.proc?.stdin!.write(`${JSON.stringify(msg)}\n`);
  }

  private send(method: string, params: Json): Promise<Json> {
    if (!this.proc) return Promise.reject(new Error("Codex belum jalan"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  private receive(msg: Json) {
    if (msg.method && msg.id !== undefined) return void this.answer(msg);
    if (msg.method) {
      for (const fn of [...this.listeners]) fn(msg.method, msg.params);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }

  /** Command dan perubahan file selalu ditolak. Tool MCP ditentuin gate punya thread-nya. */
  private async answer({ id, method, params }: Json) {
    switch (method) {
      case "mcpServer/elicitation/request": {
        const isToolCall = params._meta?.codex_approval_kind === "mcp_tool_call";
        const gate = isToolCall ? this.gates.get(params.threadId) : undefined;
        const ok = gate ? await gate(params.serverName, params._meta).catch(() => false) : false;
        return this.write({ id, result: { action: ok ? "accept" : "decline", content: ok ? {} : null, _meta: null } });
      }
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        return this.write({ id, result: { decision: "decline" } });
      default:
        return this.write({ id, error: { code: -32601, message: "Nggak didukung Duo Studio" } });
    }
  }

  setGate(threadId: string, gate: (server: string, meta: Json) => Promise<boolean>) {
    this.gates.set(threadId, gate);
    return () => void this.gates.delete(threadId);
  }

  async request(method: string, params: Json): Promise<Json> {
    await this.start();
    return this.send(method, params);
  }

  onNotification(fn: (method: string, params: Json) => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  onExit(fn: (e: Error) => void) {
    this.exitListeners.add(fn);
    return () => void this.exitListeners.delete(fn);
  }

  stop() {
    this.proc?.kill();
  }
}
