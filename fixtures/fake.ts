/** Agen palsu buat tes. Nggak ada yang nyentuh AI, Studio, Blender, atau ElevenLabs. */
import assert from "node:assert/strict";
import type { Brief, CodeOp, Criterion, Review, StagePlan, State } from "../shared.ts";
import type { Agents, ChatAnswer, ChatInput, ConsultInput, Job, Outcome, PlanInput, RunContext, Worker } from "../server/agents.ts";
import { Access } from "../server/access.ts";
import { Backups } from "../server/backup.ts";
import { Chat } from "../server/chat.ts";
import { Flow } from "../server/flow.ts";
import { type ActRequest, Ledger } from "../server/ledger.ts";
import { Roles } from "../server/roles.ts";
import { Runner } from "../server/runner.ts";
import type { Recall } from "../server/recall.ts";
import { Store } from "../server/store.ts";
import { teamOf } from "../server/team.ts";

export const crit = (id: string, evidence: Criterion["evidence"] = "file"): Criterion => ({ id, text: `Kriteria ${id}`, evidence, required: true });
export const stage = (id: string, role: string, more: Partial<StagePlan> = {}): StagePlan => ({
  id, role, title: id, kind: "design", instructions: `kerjain ${id}`, deliverables: [], criteria: ["k1"], needs: [], tools: [], ...more,
});
export const brief = (stages: StagePlan[], criteria: Criterion[] = [crit("k1")], more: Partial<Brief> = {}): Brief => ({
  title: "Toko", goal: "g", scope: [], limits: [], risks: [], visual_direction: "", technical_notes: "", context_summary: "ringkasan", references: [], criteria, stages, ...more,
});
export type Draft = Omit<Review, "stage" | "attempt" | "at" | "selfReview">;
export const verdict = (v: Draft["verdict"], checks: [string, "pass" | "fail" | "untested"][] = [["k1", v === "pass" ? "pass" : "fail"]], corrections: Draft["corrections"] = []): Draft => ({
  verdict: v, headline: v, summary: "s", corrections, recommendation: { label: "Terima", effect: "e" },
  checks: checks.map(([criterion, status]) => ({ criterion, status, note: "n", by: "chatgpt", at: 0 })),
});
export const fix = (id: string, instruction = `benerin ${id}`) => ({ stage: id, kind: "fix" as const, instruction });
export const answer = (reply: string, more: Partial<ChatAnswer> = {}): ChatAnswer => ({ reply, title: null, topic: null, consult: null, task: null, decisions: [], art_direction: null, ...more });

interface Script {
  plan?: (i: PlanInput) => Brief | Promise<Brief>;
  review?: (prompt: string) => Draft;
  chat?: (i: ChatInput, ctx: RunContext) => ChatAnswer | Promise<ChatAnswer>;
  work?: (j: Job, ctx: RunContext) => Partial<Outcome> | Promise<Partial<Outcome>>;
  consult?: (i: ConsultInput) => string;
  status?: (id: string) => "ready" | "unavailable";
  memory?: (store: Store) => Recall;
  /** Folder sumber memory, termasuk Vault. */
  sources?: { label: string; path: string; vault: boolean }[];
  runtimes?: Partial<Record<CodeOp, string[]>>;
}

export function setup(script: Script = {}, store = new Store(":memory:"), roles = new Roles("/nggak-ada")) {
  const jobs: Job[] = [];
  const plans: PlanInput[] = [];
  const reviews: string[] = [];
  const seen: { by: string; images: string[] }[] = [];
  const chats: ChatInput[] = [];
  const consults: ConsultInput[] = [];
  const worker: Worker = {
    status: async (r) => ({ state: script.status?.(r.id) ?? "ready", note: "login dulu" }),
    work: async (job, ctx) => {
      jobs.push(job);
      seen.push({ by: job.role.id, images: job.images });
      ctx.remember(`sesi-${job.stage.id}`);
      return { report: `laporan ${job.stage.id}`, files: [], clips: [], ...(await script.work?.(job, ctx)) };
    },
    consult: async (i, ctx) => (consults.push(i), ctx.remember(`ngobrol-${i.role.id}`), script.consult?.(i) ?? `jawaban ${i.role.id}`),
    oldChats: async () => [],
    transcript: async () => ({ title: "Lama", at: 0, lines: [], partial: false }),
    adopt: async (_id, role) => ({ session: "salinan", title: "Lama", lines: [{ lane: "lu", text: "warna atap?" }, { lane: role.id, text: "merah bata" }] }),
  };
  const agents: Agents = {
    workers: { codex: worker, claude: worker },
    coordinator: {
      plan: async (_t, i, ctx) => (plans.push(i), ctx.remember("sesi-rencana"), (await script.plan?.(i)) ?? brief([stage("kode", "claude")])),
      review: async (_t, _s, prompt, _c, images) => (reviews.push(prompt), seen.push({ by: "review", images }), script.review?.(prompt) ?? verdict("pass")),
      chat: async (i, ctx) => (chats.push(i), ctx.remember("sesi-chatgpt"), (await script.chat?.(i, ctx)) ?? answer("oke")),
    },
  };
  const memory = script.memory?.(store);
  const access = new Access(store, { changed() {}, sources: () => script.sources ?? [] });
  const backups = new Backups(store, access);
  const runner = new Runner(store, access, backups, undefined, script.runtimes);
  const ledger = new Ledger(store, { changed() {}, log: (taskId, lane, kind, text) => void store.addEvent({ taskId, lane, kind, text }), asked: (a) => flow.asked(a) }, access);
  const flow: Flow = new Flow(store, agents, roles, ledger, { changed() {}, event() {} }, memory, access, backups, runner);
  const team = () => teamOf(store, roles.all().map((r) => ({ ...r, status: { state: script.status?.(r.id) ?? "ready", note: "", at: null } })), { run: flow.state().run, chats: chat.state().chats, queue: flow.state().queue, activeTaskId: flow.state().activeTaskId, actions: store.openActions() });
  const chat: Chat = new Chat(store, agents, roles, flow, { changed() {}, event() {} }, memory, access, team);
  const wait = async (ok: () => boolean, what: string | (() => string)) => {
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
      if (ok()) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.fail(`mentok nunggu ${typeof what === "string" ? what : what()}`);
  };
  const until = async (id: string, state: State) => {
    await wait(() => store.task(id)!.state === state && flow.state().activeTaskId === null, () => `${state}, sekarang ${store.task(id)!.state}: ${store.task(id)!.error}`);
    return store.task(id)!;
  };
  /** Bikin task dan setujui brief-nya. */
  const begin = async (request = "x", threadId = store.newThread("Obrolan", null).id) => {
    const { id } = flow.create(threadId, request);
    const t = await until(id, "brief_ready");
    flow.approveBrief(id, t.briefVersion);
    return id;
  };
  const pending = async (n = 1) => {
    await wait(() => store.openActions().filter((a) => a.status === "pending").length >= n, "izin");
    return store.openActions().filter((a) => a.status === "pending");
  };
  return { store, flow, chat, ledger, access, backups, runner, team, roles, jobs, plans, reviews, seen, chats, consults, until, begin, pending, wait };
}

export const act = (over: Partial<ActRequest> = {}): ActRequest => ({
  callId: Math.random().toString(36), tool: "execute_luau", kind: "studio", input: { code: "a" },
  claim: { summary: "Tambah lampu", adds: [], changes: [], removes: [], rollback: "undo" }, ...over,
});
