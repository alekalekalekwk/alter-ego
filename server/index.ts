import { createReadStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { z } from "zod";
import { CHAT, type Snapshot, type Task } from "../shared.ts";
import { ensureArtDirection, saveArtDirection } from "./art-direction.ts";
import { Chat } from "./chat.ts";
import { ClaudeBuilder } from "./claude.ts";
import { CodexDirector } from "./director.ts";
import { CodexServer } from "./codex.ts";
import { DATA, PORT, ROOT, WORKSPACE } from "./config.ts";
import { BadAction } from "./errors.ts";
import { Flow } from "./flow.ts";
import { isImage, saveUpload } from "./images.ts";
import { Store } from "./store.ts";

const store = new Store(`${DATA}/duo.db`);
store.recover();
ensureArtDirection();
const codex = new CodexServer();
const clients = new Set<ServerResponse>();
const push = (type: string, data: unknown) => {
  for (const c of clients) c.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
};

const director = new CodexDirector(codex, (...a) => flow.ask(...a));
const builder = new ClaudeBuilder((...a) => flow.ask(...a));
const snapshot = (): Snapshot => ({ ...flow.snapshot(), chat: chat.state() });
const hooks = { changed: () => push("state", snapshot()), event: (e: unknown) => push("event", e) };
const flow: Flow = new Flow(store, { director, builder }, { ...hooks, saved: writeNotes });
const chat: Chat = new Chat(store, { chatgpt: director, claude: builder }, hooks);
chat.recover();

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

const Images = z.array(z.string().refine(isImage)).max(6).default([]);
const Send = z.object({ to: z.enum(["chatgpt", "claude"]), text: z.string().max(20_000), images: Images });
const Create = z.object({ request: z.string().max(20_000), useStudio: z.boolean(), useBlender: z.boolean(), useAudio: z.boolean(), images: Images });
const Revise = z.object({ note: z.string().max(20_000), who: z.enum(["chatgpt", "claude"]).optional() });
const Answer = z.object({ decision: z.enum(["once", "task", "deny"]), note: z.string().max(5_000).optional() });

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

async function upload(req: IncomingMessage): Promise<string> {
  // Tipe image/* juga nggak bisa dikirim form dari situs lain.
  if (!req.headers["content-type"]?.startsWith("image/")) throw new BadAction("Cuma bisa gambar.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new BadAction("Gambarnya kegedean. Maksimal 8 MB.");
    chunks.push(chunk);
  }
  const name = saveUpload(Buffer.concat(chunks));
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
        res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
        return;
      }
      if (api === "api" && kind === "tasks" && id && action === "events") return json(res, 200, store.events(id));
      if (api === "images") return file(res, `${DATA}/images`, `/${kind}`);
      return file(res, `${ROOT}/web/dist`, path === "/" ? "/index.html" : path);
    }

    if (req.method === "POST" && api === "api") {
      if (kind === "images") return json(res, 200, { name: await upload(req) });
      const data = await body(req);
      if (kind === "tasks" && !id) {
        const { request, images, ...tools } = Create.parse(data);
        return json(res, 200, flow.create(request, tools, images));
      }
      if (kind === "chat") {
        if (id === "send") {
          const { to, text, images } = Send.parse(data);
          void chat.send(to, text, images);
        } else if (id === "stop") chat.stop();
        else if (id === "reset") chat.reset();
        else if (id === "art-direction") {
          const event = store.event(Number(action));
          if (event?.taskId !== CHAT || event.kind !== "art_direction") throw new BadAction("Usulannya nggak ketemu.");
          saveArtDirection(event.text);
        } else return json(res, 404, { error: "Nggak ketemu." });
        return json(res, 200, { ok: true });
      }
      if (kind === "approvals" && id) {
        const { decision, note } = Answer.parse(data);
        flow.answer(id, decision, note);
      }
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
    chat.shutdown();
    codex.stop();
    process.exit(0);
  });
}
