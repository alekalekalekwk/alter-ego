import type { Brief, Capability, Criterion, Role, StagePlan } from "../shared.ts";

export const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();
const ID = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** Rencana dari ChatGPT cuma usulan. App yang mutusin dia bisa dijalanin atau nggak. */
export function checkPlan(raw: Brief, roles: Role[], carried: Pick<Criterion, "id" | "text">[] = []): { brief: Brief; problems: string[] } {
  const problems: string[] = [];
  const byId = new Map(roles.map((r) => [r.id, r]));
  const criteria = new Set(raw.criteria.map((c) => c.id));
  const ids = new Set(raw.stages.map((s) => s.id));
  if (!raw.stages.length) problems.push("Minimal satu tahap.");
  if (raw.stages.length > 8) problems.push("Maksimal 8 tahap.");
  if (!raw.criteria.length) problems.push("Minimal satu kriteria selesai.");
  if (ids.size !== raw.stages.length) problems.push("Id tahap ada yang sama.");
  if (criteria.size !== raw.criteria.length) problems.push("Id kriteria ada yang sama.");
  for (const c of raw.criteria) if (!ID.test(c.id)) problems.push(`Id kriteria "${c.id}" nggak valid.`);
  for (const s of raw.stages) {
    const role = byId.get(s.role);
    if (!ID.test(s.id)) problems.push(`Id tahap "${s.id}" nggak valid.`);
    if (!role) problems.push(`Tahap ${s.id}: peran "${s.role}" nggak ada.`);
    const extra = role && s.tools.filter((t) => !role.can.includes(t));
    if (extra?.length) problems.push(`Tahap ${s.id}: ${role!.name} nggak punya ${extra.join(", ")}.`);
    for (const n of s.needs) if (!ids.has(n)) problems.push(`Tahap ${s.id} butuh tahap "${n}" yang nggak ada.`);
    for (const c of s.criteria) if (!criteria.has(c)) problems.push(`Tahap ${s.id} nunjuk kriteria "${c}" yang nggak ada.`);
  }
  // Yang udah lulus di task sebelumnya boleh nggak punya tahap, asal isinya beneran kriteria yang sama.
  const kept = new Set(raw.criteria.filter((c) => carried.some((k) => k.id === c.id && sameText(k.text, c.text))).map((c) => c.id));
  const loose = [...criteria].filter((c) => !kept.has(c) && !raw.stages.some((s) => s.criteria.includes(c)));
  if (loose.length) problems.push(`Kriteria tanpa tahap: ${loose.join(", ")}.`);

  // Urutin supaya yang dibutuhin selalu duluan. Sisa yang nggak kebagian berarti muter.
  const order: StagePlan[] = [];
  const left = [...raw.stages];
  while (left.length) {
    const i = left.findIndex((s) => s.needs.every((n) => !ids.has(n) || order.some((o) => o.id === n)));
    if (i < 0) {
      problems.push("Urutan tahapnya muter.");
      break;
    }
    order.push(...left.splice(i, 1));
  }
  return { brief: { ...raw, stages: order }, problems };
}

export const TOOL_NAMES: Record<Capability, string> = {
  files: "File project", run: "Tes lokal", studio_read: "Baca Roblox Studio", studio_edit: "Ubah Roblox Studio", blender: "Blender", audio: "ElevenLabs",
};
