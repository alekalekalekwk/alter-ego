/**
 * Nebak maksud pesan owner ke satu peran dari kata-katanya, tanpa manggil model. Tebakan ini cuma
 * nentuin jawaban status atau kartu pilihan. Yang ngubah task selalu nunggu klik owner.
 */
export type Intent = "status" | "preview" | "stop" | "continue" | "change" | "talk";

const STATUS = /\b(sampai|sampe|nyampe)\s+(mana|di\s?mana)\b|\b(progres(nya)?|progress|status(nya)?)\b|\b(udah|sudah|dah)\s+(selesai|kelar|beres|jadi)\b|\bmasih\s+(jalan|ngerjain|kerja)\b|\blagi\s+(ngapain|ngerjain apa)\b/i;
const PREVIEW = /\b(preview|pratinjau|render(an)?|hasil(nya)?|model(nya)?|gambar(nya)?|video(nya)?|file(nya)?)\b/i;
const SHOW = /\b(liat|lihat|kasih|tunjuk(in|kan)?|tampil(in|kan)?|kirim(in)?|mana|buka(in)?)\b/i;
const STOP = /^(?:(?:bro|eh|oke|ok|udah|tolong|coba)[\s,]+)*(stop|berhenti|hentiin|hentikan|pause|jeda|tahan)\b/i;
const CHANGE = /\b(tolong|ubah|ganti|tambah(in|kan)?|kurangin|hapus|bikin(in)?|buat(in|kan)|jangan|pakai|pake|benerin|perbaiki|revisi|lanjut(in|kan)|naikin|turunin|pindah(in|kan)?|harus(nya)?)\b/i;

const GO = /\b(lanjut(in|kan)?|terusin|teruskan|resume|continue)\b/i;
const NOT = /\b(jangan|belum|nanti|tunggu|(?:ng?ga|gak?|tidak|tak)(?:\s+(?:usah|perlu|jadi))?|berhenti|stop|kalau|setelah|habis)\b|\?/i;

/** Owner beneran nyuruh lanjut di pesan ini, bukan nanya atau ngomongin nanti. Dipakai buat mastiin perintah dari ChatGPT. */
export const wantsOn = (raw: string) => raw.trim().length <= 160 && GO.test(raw) && !NOT.test(raw);
/** Isinya cuma nyuruh lanjut, tanpa arahan lain. */
const ONLY_GO = /^(?:(?:gas+|ayo|yuk|oke?|ok|sip|yes|ya|bro|dah|udah|coba|tolong|please|langsung|claude|astra)[\s,.!]+)*(?:lanjut(?:in|kan)?|terusin|teruskan|resume|continue)(?:[\s,.!]+(?:lagi|aja|dong|bro|ya|deh|task(?:nya)?|kerjaan(?:nya)?|yang tadi|sekarang))*[\s.!]*$/i;

export function intentOf(raw: string): Intent {
  const text = raw.trim();
  if (text.length <= 60 && ONLY_GO.test(text)) return "continue";
  if (text.length <= 60 && STOP.test(text)) return "stop";
  if (text.length > 160) return CHANGE.test(text) ? "change" : "talk";
  const orders = CHANGE.test(text);
  if (!orders && STATUS.test(text)) return "status";
  if (!orders && PREVIEW.test(text) && SHOW.test(text) && !/\b(kenapa|gimana|menurut)\b/i.test(text)) return "preview";
  // Pertanyaan tetap obrolan, walau ada kata "ganti" di dalamnya.
  if (/\?\s*$|^(?:bro[\s,]+)?(kenapa|gimana|bagaimana|apa(kah)?|menurut|bisa(kah)?|kapan|berapa|siapa)\b/i.test(text)) return "talk";
  return orders ? "change" : "talk";
}
