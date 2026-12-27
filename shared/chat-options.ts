import { saidWords } from "./github-prompt.ts";
import { takenBack, toVisitor, webhookWork } from "./open-question.ts";
import { holdsTag } from "./room-routing.ts";
import { isVisitor } from "./visitors.ts";

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 5;
const MAX_OPTION_LEN = 40;
const LIST_ITEM = /^(?:[-*+]|\d+[.)]|[A-Ea-e][.)])\s+(\S.*)$/;

export type ChatOptionsDetection = {
  options: string[];
  /**
   * Exact question for the card header. Null when the heuristic cannot supply
   * a trustworthy heading (short A-or-B) — keep message prose intact.
   */
  question: string | null;
  /**
   * Preceding prose to keep in the transcript bubble when the trailing
   * question+list is rendered only in the card. Null means do not strip.
   */
  messagePrefix: string | null;
};

function stripFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "").replace(/~~~[\s\S]*?~~~/g, "");
}

function optionLabel(raw: string): string | null {
  const text = raw.trim();
  if (!text || text.length > MAX_OPTION_LEN || /\*\*|`|\[|:/.test(text) || text.endsWith("?")) {
    return null;
  }
  return text;
}

function trailingList(text: string): { prompt: string; items: string[] } | null {
  const lines = text.replace(/\s+$/, "").split("\n");
  const items: string[] = [];
  let index = lines.length - 1;
  while (index >= 0) {
    const line = lines[index]!.trim();
    if (!line) {
      if (items.length) {
        index -= 1;
        continue;
      }
      break;
    }
    const match = line.match(LIST_ITEM);
    if (!match) break;
    const item = optionLabel(match[1] ?? "");
    if (!item) return null;
    items.unshift(item);
    index -= 1;
  }
  if (items.length < MIN_OPTIONS || items.length > MAX_OPTIONS) return null;
  const questionLine = lines[index]?.trim() ?? "";
  if (questionLine.length > 120 || !questionLine.endsWith("?")) return null;
  return {
    prompt: lines.slice(0, index + 1).join("\n").trim(),
    items,
  };
}

function questionFromPrompt(prompt: string): string {
  const blocks = prompt.split(/\n{2,}/);
  const last = (blocks[blocks.length - 1] ?? prompt).trim();
  return last || prompt.trim();
}

function proseBeforeQuestion(prompt: string, question: string): string {
  const idx = prompt.lastIndexOf(question);
  if (idx <= 0) return "";
  return prompt.slice(0, idx).replace(/\s+$/, "");
}

/**
 * Strip the trailing question+list from the bubble only when the same list is
 * present at the end of the original message (offsets match the source).
 */
function prefixBeforeTrailingList(
  original: string,
  listed: { prompt: string; items: string[] },
  question: string,
): string | null {
  const fromOriginal = trailingList(original);
  if (!fromOriginal || fromOriginal.items.join("\0") !== listed.items.join("\0")) return null;
  if (!/\?\s*$/.test(fromOriginal.prompt)) return null;
  return proseBeforeQuestion(fromOriginal.prompt, questionFromPrompt(fromOriginal.prompt) || question);
}

/** Full detection for the choice card (options + optional question / prefix). */
export function detectChatOptions(text: string): ChatOptionsDetection | null {
  const body = stripFences(text).replace(/\s+$/, "");
  if (!body) return null;
  const listed = trailingList(body);
  if (listed) {
    if (!/\?\s*$/.test(listed.prompt)) return null;
    const question = questionFromPrompt(listed.prompt);
    if (!question) return null;
    const messagePrefix = prefixBeforeTrailingList(text, listed, question);
    return {
      options: listed.items,
      question,
      messagePrefix,
    };
  }
  return null;
}

/** Trailing 2-5 choices only when the prompt is a question. Never a random list. */
export function chatOptionChoices(text: string): string[] | null {
  return detectChatOptions(text)?.options ?? null;
}

/** The words are one of the choices this message offers, as a tap sends them. */
export function offersChoice(message: string | null | undefined, words: string): boolean {
  return Boolean(message && chatOptionChoices(message)?.includes(words.trim()));
}

type Line = {
  id: string; role: string; kind?: string; text?: string | null; answersCard?: string; replyToId?: string; mentionIds?: readonly string[];
  card?: { askUser?: boolean; requestId?: string }; author?: { kind: string; id: string };
};
const personWords = (line: Line) => (line.role === "user" && (line.kind ?? "text") === "text" && !webhookWork(line) && !takenBack(line) && !toVisitor(line) && !isVisitor(line.author) && line.text && saidWords(line.text).trim()) || "";

/**
 * The list a person's typed line picks from, as a tap on it does: the one it quotes, else the newest
 * while nobody wrote since. A picked name wins, and a tag too once the talk left the quoted list.
 */
export function pickedList<T extends Line>(lines: readonly T[], words: string, named: boolean, quoted?: T | null): T | undefined {
  if (named || words.trim().length > MAX_OPTION_LEN) return undefined;
  if (quoted) {
    const left = () => lines.slice(lines.findIndex((line) => line.id === quoted.id) + 1).some(personWords);
    return quoted.role === "bot" && offersChoice(quoted.text, words) && !(holdsTag(words) && left()) ? quoted : undefined;
  }
  // a newer question card takes the words itself
  const newest = lines.findLast((line) => personWords(line) || (line.card?.askUser && !line.card.requestId) || (line.role === "bot" && (line.kind ?? "text") === "text" && chatOptionChoices(line.text ?? "")));
  return newest?.role === "bot" && !holdsTag(words) && offersChoice(newest.text, words) ? newest : undefined;
}

/** The person's first words after a message, null while there are none. A choice of its list that went elsewhere reads as "". */
export function laterUserAnswer(lines: readonly Line[], messageId: string): string | null {
  const at = lines.findIndex((line) => line.id === messageId);
  const next = at < 0 ? -1 : lines.findIndex((line, i) => i > at && personWords(line));
  if (next < 0) return null;
  const line = lines[next]!, words = personWords(line);
  if (!offersChoice(lines[at]!.text, words)) return words;
  const list = line.answersCard ?? (line.mentionIds?.length ? undefined : line.replyToId ?? pickedList(lines.slice(0, next), words, false)?.id);
  return list === messageId ? words : "";
}
