import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { STUDIO_COMMAND } from "./config.ts";
import { readLines } from "./lines.ts";

type Json = any;

/**
 * Baca kondisi Studio langsung dari app, bukan dari cerita AI. Cuma manggil tool baca yang
 * ditulis di file ini.
 */
export function callStudio(tool: "list_roblox_studios" | "script_read", args: Json, command = STUDIO_COMMAND, argv: string[] = []): Promise<{ text: string; error: boolean }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, argv, { stdio: ["pipe", "pipe", "ignore"] });
    const end = (fn: () => void) => {
      clearTimeout(timer);
      proc.kill();
      fn();
    };
    const timer = setTimeout(() => end(() => reject(new Error("Roblox Studio nggak ngejawab."))), 15_000);
    const send = (msg: Json) => proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    proc.on("error", () => end(() => reject(new Error("Konektor Roblox Studio nggak bisa dijalanin."))));
    proc.on("exit", () => end(() => reject(new Error("Konektor Roblox Studio berhenti."))));
    proc.stdin.on("error", () => {});
    readLines(proc.stdout, 50 * 1024 * 1024, (line) => {
      let msg: Json;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/call", params: { name: tool, arguments: args } });
      }
      if (msg.id === 2) {
        if (msg.error) return end(() => reject(new Error(msg.error.message)));
        const text = (msg.result?.content ?? []).filter((c: Json) => c.type === "text").map((c: Json) => c.text).join("\n");
        end(() => resolve({ text, error: !!msg.result?.isError }));
      }
    }, () => end(() => reject(new Error("Jawaban Studio kegedean."))));
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "duo-studio", version: "0.2.0" } } });
  });
}

export interface Target {
  /** Berubah kalau place, universe, atau mode-nya berubah. */
  key: string;
  label: string;
}

export function parseTarget(text: string, studioId: unknown, datamodel: unknown): Target {
  const s = (JSON.parse(text).studios as Json[] | undefined)?.find((x) => x.id === studioId);
  if (!s) throw new Error("Place yang dituju udah nggak kebuka di Studio.");
  const name = String(s.name).replace(/\s*\(placeId: \d+\)$/, "");
  const mode = datamodel && datamodel !== s.mode ? `${s.mode}, target ${datamodel}` : String(s.mode);
  return {
    key: [s.id, s.placeId ?? s.file ?? s.name, s.universeId ?? "", s.mode, datamodel ?? ""].join("|"),
    label: [name, mode, s.placeId && `place ${s.placeId}`].filter(Boolean).join(" · "),
  };
}

export interface StudioProbe {
  target(input: Json): Promise<Target>;
  /** Sidik jari script yang mau diedit, buat tahu kalau isinya berubah sebelum diizinin. */
  script(input: Json): Promise<string>;
}

export const studioProbe: StudioProbe = {
  target: async (input) => parseTarget((await callStudio("list_roblox_studios", {})).text, input.studio_id, input.datamodel_type),
  script: async (input) => {
    const { text, error } = await callStudio("script_read", { studio_id: input.studio_id, datamodel_type: "Edit", target_file: input.file_path });
    return error ? "belum ada" : createHash("sha256").update(text).digest("hex");
  },
};
