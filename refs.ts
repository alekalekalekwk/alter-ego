/** Alamat gambar dan file di Markdown. Dipakai server dan tampilan, supaya dua-duanya baca hal yang sama. */

const CODE = "(?:^|\\n)(`{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?(?:\\n\\1[ \\t]*(?=\\n|$)|$)|`[^`\\n]+`";
const LABEL = "\\[((?:\\\\.|[^\\]\\\\\\n])*)\\]";
/** Path lokal tanpa kurung siku-siku: `![a](/Users/x/Hasil (final).png)`. */
const BARE = new RegExp(
  `${CODE}|(!?)${LABEL}\\(\\s*((?:\\/|~\\/|file:\\/\\/|\\.{1,2}\\/|[^\\s()<>:#?]+\\/)[^\\n<>]*?\\.[A-Za-z0-9]{1,6})(\\s+"[^"\\n]*")?\\s*\\)`,
  "g",
);

/** Markdown baku nggak nerima spasi atau kurung di alamat, padahal nama file Mac sering begitu. */
export function fixPaths(text: string): string {
  return text.replace(BARE, (all, _fence, bang, label, path, title = "") =>
    path === undefined || !/[\s()]/.test(path) ? all : `${bang}[${label}](<${path}>${title})`);
}

export interface Ref {
  image: boolean;
  to: string;
}

const ANY = new RegExp(`${CODE}|(!?)${LABEL}\\(\\s*(?:<([^>\\n]+)>|([^\\s()<>]+))`, "g");
const DEFINED = /^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm;

export function refsIn(text: string): Ref[] {
  const fixed = fixPaths(text);
  const out = [...fixed.matchAll(ANY)].flatMap((m) => (m[4] || m[5] ? [{ image: m[2] === "!", to: (m[4] ?? m[5])! }] : []));
  return [...out, ...[...fixed.matchAll(DEFINED)].map((m) => ({ image: true, to: (m[1] ?? m[2])! }))];
}

export const plain = (to: string) => {
  try {
    return decodeURI(to);
  } catch {
    return to;
  }
};
