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
  question: string;
  /** Original text outside the question and its choices, kept in the bubble. */
  messagePrefix: string;
};

function optionLabel(raw: string): string | null {
  const text = raw.trim();
  if (!text || text.length > MAX_OPTION_LEN || /\*\*|`|\[|:/.test(text) || text.endsWith("?")) {
    return null;
  }
  return text;
}

export function detectChatOptions(text: string): ChatOptionsDetection | null {
  if (!text.includes("?")) return null;
  const source = text.trimEnd().split("\n");
  let fence = "";
  let listed = false;
  let reach = 3;
  let quoted = 0;
  const lines = source.map((raw) => {
    const line = raw.trim();
    const quote = /^(?: {0,3}> ?)*/.exec(raw)![0];
    const depth = quote.split(">").length - 1;
    const body = raw.slice(quote.length).replaceAll("\t", "    ");
    if (depth < quoted || (listed && /^\S/.test(body))) fence = "";
    if (!fence) {
      const open = /^( *(?:(?:[-*+]|\d{1,9}[.)]) +)*)(`{3,}|~{3,})/.exec(body);
      if (!open) return line;
      fence = open[2]!;
      quoted = depth;
      listed = Boolean(open[1]!.trim());
      reach = open[1]!.length + 3;
    } else {
      const end = /^( *)(`{3,}|~{3,})\s*$/.exec(body);
      if (end && depth === quoted && end[1]!.length <= reach && end[2]!.startsWith(fence)) fence = "";
    }
    return null;
  });

  const end = lines.findLastIndex((line) => line && LIST_ITEM.test(line));
  if (end < 0) return null;
  const tail = lines.slice(end + 1);
  if (tail.includes("") && tail.some(Boolean)) return null;
  const options: string[] = [];
  let index = end;
  while (index >= 0) {
    const line = lines[index];
    if (line === "") {
      index--;
      continue;
    }
    const match = line?.match(LIST_ITEM);
    if (!match) break;
    const item = optionLabel(match[1] ?? "");
    if (!item || options.length === MAX_OPTIONS) return null;
    options.unshift(item);
    index--;
  }
  const question = lines[index];
  if (options.length < MIN_OPTIONS || !question?.endsWith("?") || question.length > 120) return null;
  return {
    options,
    question,
    messagePrefix: [...source.slice(0, index), ...source.slice(end + 1)].join("\n").trimEnd(),
  };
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
  const list = line.answersCard || (line.mentionIds?.length ? undefined : line.replyToId ?? line.answersCard ?? pickedList(lines.slice(0, next), words, false)?.id);
  return list === messageId ? words : "";
}
