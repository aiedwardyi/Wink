// What a recall row may hold, kept apart from the index so Dreaming checks a note without loading SQLite.
import { redactSecretsInText } from "./redact.ts";
import { secretLike } from "./secret-like.ts";

const SEPARATOR = /^\|[\s:|-]+\|?$/;
const STRUCK = /^[-*\s|]*(?:\d+\s*\|\s*)?~~/;

export const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// the Korean particles a noun carries: a long one or 에, 로, 와, 과, 랑 may take a second (에서는, 까지만), and 씨 or 님 may stand before any
const PARTICLE = /^(?:[씨님]?(?:(?:에서|에게서?|한테서?|께서|까지|부터|보다|처럼|마다|밖에|이랑|으로|하고|대로|[에로와과랑])[은는이가을를도만의]?|[은는이가을를도만의])|[씨님])$/;
const PARTICLE_CHARS = 5;
const AFTER_CONSONANT = /^(?:[은이을과]|으로)/;
const AFTER_VOWEL = /^[는가를와랑로]/;
// a one-syllable noun is not cut where many words end so by themselves: 도로, 회의, 온도, 불만, 사랑, 날씨
const NOT_AFTER_ONE = /^[로의도만랑씨님]/;
const isHangul = (code: number) => code >= 0xac00 && code <= 0xd7a3;

function carries(noun: string, particle: string): boolean {
  if (!PARTICLE.test(particle) || /^\d+$/.test(noun)) return false;
  const end = noun.charCodeAt(noun.length - 1);
  if (!isHangul(end)) return true;
  if (noun.length === 1 && NOT_AFTER_ONE.test(particle)) return false;
  // a particle's form follows the syllable before it, so 사과 is no 사 + 과; after ㄹ (8) it is 로
  const closing = (end - 0xac00) % 28;
  return closing ? !AFTER_VOWEL.test(particle) || (closing === 8 && particle.startsWith("로")) : !AFTER_CONSONANT.test(particle);
}

/** The noun a Korean particle hangs on (보고서를 → 보고서, pdf는 → pdf), or the word as it is. */
export function withoutParticle(word: string): string {
  if (!isHangul(word.charCodeAt(word.length - 1))) return word;
  for (let at = Math.max(1, word.length - PARTICLE_CHARS); at < word.length; at++) {
    if (carries(word.slice(0, at), word.slice(at))) return word.slice(0, at);
  }
  return word;
}

/** Search terms for text matched by its letters: each as typed, then its noun; one too short to tell words apart stays out. */
export const withNouns = (terms: string[]) =>
  [...new Set(terms.flatMap((term) => [term, withoutParticle(term)].filter((form) => form === term || form.length >= (/^\p{ASCII}*$/u.test(form) ? 3 : 2))))];

// Rows come from files a bot can be talked into writing, so nothing here may read as markup or as Wink's own framing.
// placeholders: a bare <name> such as <user> stays readable as ‹name›, which no reader takes for a tag
export function clean(line: string, placeholders = false): string {
  const text = (placeholders ? line.replace(/<([a-zA-Z][\w-]*)>/g, "‹$1›") : line)
    .replace(/<\/?[a-zA-Z!][^<>]*>/g, " ")
    .replace(/<(?=[a-zA-Z/!])/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\[\s*\/?\s*Wink\b[^\]]*\]?/gi, " ")
    .replace(/current\s*message\s*:/gi, "current message -")
    .replace(/\s+/g, " ")
    .replace(/^[\s|]+|[\s|]+$/g, "");
  return redactSecretsInText(text);
}

/** A part of a choice as recall sends it; empty when it is withheld. */
// the dash keeps "#fff" from reading as a heading
export const choicePart = (part: string) => (hiddenFromRecall(`- ${part}`) ? "" : clean(part));

/** A line recall never returns as a row; Dreaming keeps such a note in MEMORY.md. */
export function hiddenFromRecall(raw: string): boolean {
  const line = raw.trim();
  // a split could part a label from its value, so the whole row is withheld, as Auto Notes does
  return !line || SEPARATOR.test(line) || line.startsWith("#") || STRUCK.test(line) || secretLike(line) || !words(clean(line)).length;
}
