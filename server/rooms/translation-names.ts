import { createHash, randomBytes } from "node:crypto";

import { respellsName } from "./name-spelling.ts";

/** Why an answer can't be shown, as the short code the log keeps. */
export class UnusableAnswer extends Error {
  readonly code: "empty" | "untranslated" | "name-marker" | "name-left-out" | "name-respelled";
  constructor(code: UnusableAnswer["code"]) {
    super(code.startsWith("name-") ? "translation changed name markers" : `translation ${code}`);
    this.code = code;
  }
}

const HALF_MARKER = /(?:<|&lt;)\/?\s*name_/i;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function protectTranslationNames(text: string, names: readonly string[]) {
  const candidates = [...new Set(names.filter((name) => name.trim() && text.includes(name)))].sort((a, b) => b.length - a.length);
  const nonce = randomBytes(8).toString("hex");
  const held: Array<{ tag: string; name: string }> = [];
  const pattern = candidates.map((name) =>
    `${/^[a-z0-9_]/i.test(name) ? "(?<![a-zA-Z0-9_])" : ""}${escapeRegExp(name)}${/[a-z0-9_]$/i.test(name) ? "(?![a-zA-Z0-9_])" : ""}`).join("|");
  const marked = pattern ? text.replace(new RegExp(pattern, "g"), (name) => {
    const tag = `name_${nonce}_${held.length}`;
    held.push({ tag, name });
    return `<${tag}>${name}</${tag}>`;
  }) : text;
  let hidden = 0;
  const without = (value: string) => pattern ? value.replace(new RegExp(`(?:${pattern})[님씨]?`, "g"), " ") : value;
  return {
    text: marked,
    /** The same line with each name behind an empty marker: an AI can't respell a name it never saw. */
    hiddenText: pattern ? text.replace(new RegExp(pattern, "g"), () => `<name_${nonce}_${hidden++}/>`) : text,
    hasNames: held.length > 0,
    cacheKey: createHash("sha256").update(JSON.stringify(held.map(({ name }) => name))).digest("hex"),
    without,
    /**
     * The answer with every name as the source spells it. A repeat may be left out or used twice.
     * A person missing altogether is fine only when the names were hidden: otherwise the answer may hold them respelled.
     */
    restore(translated: string, hidden = false): string {
      if (!held.length) return translated;
      for (const { tag, name } of held) {
        const marker = new RegExp(`<${tag}\\s*/>|<${tag}>(${escapeRegExp(name)}|[^<>\\n]{0,60})</${tag}>`, "g");
        translated = translated.replace(marker, (_marker, inner?: string) => inner?.includes(name) ? inner : name);
      }
      if (translated.toLowerCase().includes(nonce) || (HALF_MARKER.test(translated) && !HALF_MARKER.test(text))) throw new UnusableAnswer("name-marker");
      const kept: string[] = translated.match(new RegExp(pattern, "g")) ?? [];
      const mentions = (list: readonly string[], name: string) => list.filter((entry) => entry === name).length;
      const source = held.map(({ name }) => name);
      const short = [...new Set(source)].filter((name) => mentions(kept, name) < mentions(source, name));
      if (short.some((name) => respellsName(name, without(translated), text))) throw new UnusableAnswer("name-respelled");
      if (!hidden && short.some((name) => !kept.includes(name))) throw new UnusableAnswer("name-left-out");
      return translated;
    },
  };
}
