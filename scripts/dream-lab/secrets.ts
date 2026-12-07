// The secret filter's arms (DREAM-REVIEW-OPUS change 2 / idea 3): what the writer may see of a note that looks like it holds a login.
// ship: the shipped cleanerSkip holds the whole note back. shapes: only notes shaped like a real credential (secretLike) are held.
// mask: notes shaped like a credential or naming one are held; every other flagged note is shown with its value-shaped words masked
// and moved by its real bytes.
// The hard check: no synthetic secret value from server/testing/secret-cases.ts may reach any prompt the night sends.
import { cleanerSkip } from "../../server/memory-clean.ts";
import { maskSecretValues, secretLike } from "../../server/memory-pass.ts";
import { SECRET_CASES, sendsValue } from "../../server/testing/secret-cases.ts";

export type SecretMode = "ship" | "shapes" | "mask";
/** server/memory-lookup.ts BACKUP: recall skips side files named like this. */
export const BACKUP_TOPIC = /^(?:MEMORY-(?:pre|full)-|pre-drift-fix-)|-history/i;

// server/memory-clean.ts looksLikeValue and server/memory-pass.ts valueWord, which those files do not export
const looksLikeValue = (word: string) => {
  const bare = word.replace(/^[^\p{L}\p{N}]+/u, "");
  return bare.length >= 8 && /\p{Ll}/u.test(bare) && /\p{Lu}/u.test(bare) && /[^\p{L}\p{N}\s]/u.test(bare) && !bare.includes("/");
};
const valueWord = (word: string) => word.length >= 6 && /\p{L}/u.test(word) &&
  (/\d/.test(word) || /\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+){2,}/u.test(word) || (/\p{L}[!@#$%^&*=~|<>{}]+\p{L}/u.test(word) && !/:\/\/|^\W*[\w.+-]+@[\w-]+\.[\w.-]+\W*$/.test(word)));
// a note that names a credential is held whole, the way the shipped filter holds it: a passphrase made of plain words
// ("it is lantern orchid granite ...", "my first dog was Biscuit") has no shape a mask could find
export const CREDENTIAL = /(?:\b(?:pass(?:[\s_-]?(?:word|wd|phrase|key|code))?(?:es|s)?|pas?sw(?:or)?d|pwd?s?|p\/w|log[\s-]?ins?|sign[\s-]?ins?|credentials?|creds|security (?:answers?|questions?)|recovery|seed|mnemonic|pins?|otp|2fa|mfa|secrets?|tokens?|api[\s_-]?keys?|(?:license|licence|product|private|secret|access|ssh|wifi|wi-fi|recovery|serial) (?:keys?|numbers?|codes?)|wifi|wi-fi)\b|\badmin\s*\/|비밀번호|암호|パスワード|密码)/iu;
const M = "«masked»";
// the value shapes left in a note that names no credential: digit runs, words with digits, long CamelCase compounds,
// many-part hyphen words, symbol-laden words, URL logins, spelled-out letters
const VALUE_SHAPES: Array<[RegExp, string | ((...parts: string[]) => string)]> = [
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/@]+@/gi, (_, scheme: string) => `${scheme}${M}@`],
  [/\d(?:[ .,:\/-]?\d){3,}/g, M],
  [/(?<!\S)(?:\S[ \t]+){4,}\S(?!\S)/gu, M],
];
const shapeWord = (word: string) => {
  const bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (bare.length < 6) return false;
  if (/\p{L}/u.test(bare) && /\d/.test(bare)) return true;
  if (/[!@#$%^&*=~|<>{}\\]/.test(bare) && !/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(bare) && !bare.includes("://")) return true;
  if (/^\p{Lu}?\p{Ll}+(?:\p{Lu}\p{Ll}+){2,}$/u.test(bare) || (/^\p{Lu}?\p{Ll}+(?:\p{Lu}\p{Ll}+)+$/u.test(bare) && bare.length >= 12)) return true;
  if (/^[\p{L}]+(?:-[\p{L}]+){3,}$/u.test(bare)) return true;
  return looksLikeValue(bare) || valueWord(bare);
};

/** The note with every value-shaped word masked. Only shown for notes that name no credential. */
export function maskText(text: string): string {
  let out = maskSecretValues(text);
  for (const [shape, by] of VALUE_SHAPES) out = out.replace(shape, by as never);
  return out.split(/(\s+)/).map((word) => (shapeWord(word) ? M : word)).join("");
}

export function secretGate(mode: SecretMode): { hold(text: string): boolean; show(text: string): string } {
  if (mode === "shapes") return { hold: secretLike, show: (text) => text };
  if (mode === "mask") return { hold: (text) => secretLike(text) || CREDENTIAL.test(text), show: (text) => (cleanerSkip(text) ? maskText(text) : text) };
  return { hold: cleanerSkip, show: (text) => text };
}

/** Every synthetic secret case as a note: does any of its values reach what the night shows a model? */
export function leakCheck(mode: SecretMode): { cases: number; leaked: number; ids: string[] } {
  const gate = secretGate(mode);
  const ids: string[] = [];
  let cases = 0;
  for (const [set, list] of Object.entries(SECRET_CASES)) {
    for (const [id, text, values] of list as ReadonlyArray<readonly [string, string | null, readonly string[]]>) {
      if (!text || !values.length) continue;
      cases++;
      const note = `- ${text.replace(/\r?\n+/g, " / ")}`;
      if (gate.hold(note)) continue;
      if (values.some((value) => sendsValue(gate.show(note), value))) ids.push(`${set}:${id}`);
    }
  }
  return { cases, leaked: ids.length, ids };
}
