import { createReadStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { z } from "zod";
import type { Task } from "../shared.ts";
import { ClaudeBuilder } from "./claude.ts";
import { CodexDirector } from "./director.ts";
import { CodexServer } from "./codex.ts";
import { DATA, PORT, ROOT, WORKSPACE } from "./config.ts";
import { BadAction, Flow } from "./flow.ts";
import { Store } from "./store.ts";

const store = new Store(`${DATA}/duo.db`);
store.recover();
const codex = new CodexServer();
const clients = new Set<ServerResponse>();
const push = (type: string, data: unknown) => {
  for (const c of clients) c.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
};

const flow: Flow = new Flow(
  store,
  { director: new CodexDirector(codex, (...a) => flow.ask(...a)), builder: new ClaudeBuilder((...a) => flow.ask(...a)) },
  { changed: () => push("state", flow.snapshot()), event: (e) => push("event", e), saved: writeNotes },
);

/** Simpan brief dan review ke folder project, biar tetap kebaca di luar app. */
function writeNotes(t: Task) {
  if (!t.brief) return;
  const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
  const { brief: b, review: r } = t;
  const dir = `${WORKSPACE}/tasks/${t.id}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    `${dir}/brief.md`,
    `# ${b.title}\n\n${b.summary}\n\n## Arah visual\n\n${b.visual_direction}\n\n## Catatan teknis\n\n${b.technical_notes}\n\n## Yang dibuat\n\n${list(b.deliverables)}\n\n## Kriteria selesai\n\n${list(b.acceptance)}\n\n## Aset dari ChatGPT\n\n${list(b.assets ?? []) || "Nggak ada."}\n`,
  );
  if (r) writeFileSync(`${dir}/review.md`, `# Review: ${r.verdict}\n\n${r.summary}\n\n${list([...r.issues, ...(r.asset_issues ?? [])])}\n`);
}

const Create = z.object({ request: z.string().max(20_000), useStudio: z.boolean(), useBlender: z.boolean(), useAudio: z.boolean() });
const Revise = z.object({ note: z.string().max(20_000), who: z.enum(["chatgpt", "claude"]).optional() });
const Answer = z.object({ decision: z.enum(["once", "task", "deny"]) });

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
  res.writeHead(200, { "content-type": MIME[extname(full)] ?? "application/octet-stream" });
  createReadStream(full).pipe(res);
}

const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

const server = createServer(async (req, res) => {
  try {
    // App ini bisa nyuruh AI ngubah file, jadi cuma halaman lokalnya sendiri yang boleh manggil.
    const origin = req.headers.origin;
    if (!HOSTS.has(req.headers.host ?? "") || (origin && !HOSTS.has(origin.replace("http://", "")))) {
      return json(res, 403, { error: "Ditolak." });
    }
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    const [, api, kind, id, action] = path.split("/");

    if (req.method === "GET") {
      if (path === "/api/stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        clients.add(res);
        req.on("close", () => clients.delete(res));
        res.write(`event: state\ndata: ${JSON.stringify(flow.snapshot())}\n\n`);
        return;
      }
      if (api === "api" && kind === "tasks" && id && action === "events") return json(res, 200, store.events(id));
      if (api === "images") return file(res, `${DATA}/images`, `/${kind}`);
      return file(res, `${ROOT}/web/dist`, path === "/" ? "/index.html" : path);
    }

    if (req.method === "POST" && api === "api") {
      const data = await body(req);
      if (kind === "tasks" && !id) {
        const { request, ...tools } = Create.parse(data);
        return json(res, 200, flow.create(request, tools));
      }
      if (kind === "approvals" && id) flow.answer(id, Answer.parse(data).decision);
      else if (kind === "tasks" && id && action === "approve") flow.approve(id);
      else if (kind === "tasks" && id && action === "revise") {
        const { note, who } = Revise.parse(data);
        flow.revise(id, note, who);
      }
      else if (kind === "tasks" && id && action === "stop") flow.stop(id);
      else if (kind === "tasks" && id && action === "resume") flow.resume(id);
      else return json(res, 404, { error: "Nggak ketemu." });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: "Nggak ketemu." });
  } catch (e) {
    const known = e instanceof BadAction || e instanceof z.ZodError;
    if (!known) console.error(e);
    if (!res.headersSent) json(res, known ? 400 : 500, { error: e instanceof BadAction ? e.message : "Permintaannya gagal diproses." });
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`Duo Studio jalan di http://localhost:${PORT}`));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    flow.shutdown();
    codex.stop();
    process.exit(0);
  });
}
