import { z } from "zod";

import { answersQuestion, isAskUserCard, shownAnswer, takenBack } from "../shared/open-question.ts";
import { asks, beforeRequest, observation, saysNothing } from "../shared/pick-observation.ts";
import { entryTime } from "../shared/timeline-time.ts";
import { cutText } from "./group-steps.ts";
import { typedWords } from "./pick-sources.ts";
import type { PickEntry } from "./picks.ts";
import { secretLike } from "./secret-like.ts";
import type { Message } from "./store.ts";

const forecast = z.object({ text: z.string(), at: z.number().int(), questionId: z.string() });
const actual = z.object({
  text: z.string().min(1),
  who: z.enum(["person", "bot", "check"]),
  messageId: z.string().min(1),
  answerId: z.string().optional(),
  at: z.number().int(),
  asExpected: z.boolean().optional(),
  /** When the bot reported it on the card, and the reports it took the place of there. */
  told: z.number().int().optional(),
  gone: z.array(z.number().int()).optional(),
  full: z.string().optional(),
});
type Actual = z.infer<typeof actual>;
export type PickResult = Omit<Actual, "full">;
export type ResultReader = (pick: Readonly<PickEntry>, messages: readonly Message[]) => PickResult | undefined;
export type PickOutcome = { expect?: string; actual?: Actual };

const EXPECTED = "<!-- Expected ";
const ACTUAL = "<!-- Actual ";
// A single Markdown comment survives an older PC's merge and stays outside its recall index.
const line = (prefix: string, value: z.infer<typeof forecast> | Actual) => prefix + JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("--", "\\u002d\\u002d") + " -->";
function parse<T>(raw: string, prefix: string, schema: z.ZodType<T>): T | undefined {
  if (!raw.endsWith(" -->")) return;
  try { return schema.safeParse(JSON.parse(raw.slice(prefix.length, -4))).data; } catch { return; }
}

const check = /\b(?:0 issues?|page checks?|live verify)\b|(?:문제|이슈) ?0 ?개|0 ?개 ?(?:문제|이슈)|페이지 (?:검사|확인)/i;
const file = /(?:^|\s|[\x60"'(])[^\s]+\.[a-z][a-z0-9]*\b/i;
const tool = /^(?:[\w.-]+_[\w.-]+|[\w.-]+\(\)|bash|shell|powershell|grep|glob|ls|read|write|edit|search|web|fetch|playwright|vitest|npm|git|\w*lint|test|verify|build|check|run|테스트|빌드|검사|검증|실행|검색)[.!]?$/i;

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const shows = (text: string) => /\p{L}/u.test(text) && !secretLike(flat(text));
const plain = (text: string) => shows(text) && !check.test(flat(text)) && !file.test(flat(text)) && !tool.test(flat(text));

export const validExpectation = (text: string) => !/[\r\n]/.test(text) && plain(text) && text.trim().split(/\s+/).length <= 12;

// Some short forms never end a sentence, others only not in front of a small letter or a number.
const title = /(?<![\p{L}\p{N}.])(?:Dr|Mrs?|Ms|St|Prof|Rev|Gen|Sen|Gov|vs|etc|e\.g|i\.e)$/u;
const shortForm = /(?<![\p{L}\p{N}.])(?:\p{L}(?:\.\p{L}+)+|nos?|approx|max|min|ca|fig|vol|inc|ltd|corp|co|dept|jr|sr|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun)$/iu;

/** Where each sentence starts and ends. A line ends one too, unless it leads in a list; "..." and "Dr." end none. */
function sentences(text: string): [number, number][] {
  const found: [number, number][] = [];
  let from = 0;
  for (const { 0: end, 1: mark = "", index } of text.matchAll(/(?<![.!?。！？])([.!?。！？❓❔⁉⁈]+)\uFE0F?["'”’»)\]*_`~ㄱ-ㅣ]*(?=\s|$)|(?<!:[*_ \t]*)\n/g)) {
    if (mark.startsWith("..")) continue;
    const head = text.slice(Math.max(from, index - 12), index);
    if (mark === "." && (title.test(head) || (shortForm.test(head) && /^\s*[\p{Ll}\d]/u.test(text.slice(index + end.length))))) continue;
    found.push([from, index + end.length]);
    from = index + end.length;
  }
  return from < text.length ? [...found, [from, text.length]] : found;
}

/** The sentence goes on behind a full stop or a line break: a small letter or a number follows, or a line without a mark. */
const goesOn = (part: string, next: string) => !asks(part) && !asks(next)
  && (/^[ \t]*\n?[ \t]*(?:\p{Ll}|\d(?!\d*[.)](?:\s|$)))/u.test(next) || (part.endsWith("\n") && /^[ \t]*\p{Lo}/u.test(next)));

/** What the sender typed themselves, without the question a card answer names in front. */
const ownWords = (source: Message) => shownAnswer({ ...source, text: typedWords(source) }).trim();

/** The whole sentences a quote stands in: a part alone can say the opposite of its message. None for a question, nor for a person's request alone. */
function statement(source: Message, quote: string): string | undefined {
  if (!source.text?.includes(quote) || !plain(quote)) return;
  const words = ownWords(source);
  const parts = sentences(words);
  const part = (index: number) => words.slice(...parts[index]!);
  const word = /[\p{L}\p{N}_-]/u;
  const refused = new Set<string>();
  for (let at = words.lastIndexOf(quote); at >= 0; at = at ? words.lastIndexOf(quote, at - 1) : -1) {
    const end = at + quote.length;
    if ((word.test(quote[0]!) && word.test(words[at - 1] ?? "")) || (word.test(quote.at(-1)!) && word.test(words[end] ?? ""))) continue;
    let first = parts.findIndex(([, to]) => to > at);
    let last = parts.findLastIndex(([from]) => from < end);
    const place = `${first} ${last}`;
    if (refused.has(place)) continue;
    refused.add(place);
    const near = parts.slice(first, last + 1).map(([from, to]) => words.slice(from, to));
    let to = parts[last]![1];
    if (near.every((text) => asks(text) || saysNothing(text))) {
      to = parts[last]![0] + beforeRequest(part(last)).length;
      if (first !== last || to < end) continue;
    }
    if (source.role === "user" && !observation(words.slice(parts[first]![0], to))) continue;
    while (first > 0 && goesOn(part(first - 1), part(first))) first -= 1;
    while (to === parts[last]![1] && last < parts.length - 1 && goesOn(part(last), part(last + 1))) to = parts[last += 1]![1];
    const whole = words.slice(parts[first]![0], to).trim();
    if (shows(whole)) return whole;
  }
}

export const tellsResult = (source: Message, quote: string): boolean => statement(source, quote) !== undefined;

// decisions.md is read at every turn, so a result stays as long as a pick's other words
const RESULT_MAX = 400;

/** The quote with the words around it, `dots` where some are left out. */
function around(full: string, text: string, dots = ""): string {
  if (full.length <= RESULT_MAX) return full;
  if (text.length > RESULT_MAX) return `${cutText(text, RESULT_MAX - 3).replace(/\s+\S*$/, "")}...`;
  const start = full.indexOf(text);
  const end = start + text.length;
  const room = Math.floor((RESULT_MAX - text.length) / 2);
  const from = start <= room ? 0 : Math.min(start, full.indexOf(" ", start - room) + 1 || start);
  const to = full.length - end <= room ? full.length : Math.max(end, full.lastIndexOf(" ", end + room));
  return (from ? dots : "") + full.slice(from, to) + (to < full.length ? dots : "");
}

// The Timeline shows a bot's words as they read in the chat. Signs between numbers or in a name ("3**2", "__init__") are no marks.
const withoutMarks = (text: string) => text.replace(/^(?:[-*•]|\d+[.)])\s+/, "")
  .replace(/`([^`\n]*)`|(?<!\w)__\w+__(?!\w)|\*\*|__|`/g, (mark, code: string | undefined, at: number, whole: string) => {
    if (code !== undefined || mark.length !== 2) return code ?? (mark === "`" ? "" : mark);
    const beside = [whole[at - 1] ?? " ", whole[at + 2] ?? " "];
    return [/\w/, /\s/].some((kind) => beside.every((sign) => kind.test(sign))) ? mark : "";
  });

const before = (pick: PickEntry, at: number) => pick.binding !== "unbound" && entryTime(pick) < at;

export function pickOutcome(pick: PickEntry): PickOutcome {
  const outcome: PickOutcome = {};
  if (pick.kind || pick.binding === "unbound") return outcome;
  const results: Actual[] = [];
  for (const raw of pick.extra) {
    if (raw.startsWith(EXPECTED)) {
      const saved = parse(raw, EXPECTED, forecast);
      if (saved && saved.questionId === pick.questionId && saved.at < entryTime(pick) && validExpectation(saved.text)) outcome.expect = saved.text;
    } else if (raw.startsWith(ACTUAL)) {
      const saved = parse(raw, ACTUAL, actual);
      if (saved && (!saved.answerId || saved.answerId === pick.messageId) && shows(saved.text) && before(pick, saved.at)) results.push(saved);
    }
  }
  const standing = results.filter((saved) => !results.some((other) => dropped(saved, other)));
  for (const saved of standing.length ? standing : results) if (!outcome.actual || prefer(saved, outcome.actual)) outcome.actual = saved;
  return outcome;
}

/** The other report took its place on the card. */
const dropped = (report: Actual, by: Actual) => report.told !== undefined && !!by.gone?.includes(report.told);

function prefer(next: Actual, prior: Actual): boolean {
  if (next.who !== prior.who && (next.who === "person" || prior.who === "person")) return next.who === "person";
  if ((next.answerId || prior.answerId) && next.told !== undefined && prior.told !== undefined) {
    if (next.told !== prior.told) return next.told > prior.told;
    // For the same report, the copy tied to the answer supersedes an older reader's guess.
    if (next.answerId !== prior.answerId) return !!next.answerId;
  }
  return next.who === "bot" && prior.who === "bot" ? next.at > prior.at : next.at < prior.at;
}

export function savePickResult(pick: PickEntry, result: PickResult, source: Message | undefined): boolean {
  const { text, who, messageId, answerId, at, asExpected, told } = result;
  if (pick.kind || (answerId && answerId !== pick.messageId) || !source || source.kind !== "text" || source.id !== messageId || takenBack(source) || source.comm || source.queued) return false;
  if (!Number.isSafeInteger(at) || (source.actedAt ?? source.at) !== at || !before(pick, at)) return false;
  if (who === "person" ? !answersQuestion(source) : source.role !== "bot") return false;
  const words = statement(source, text);
  if (!words) return false;
  const { actual: prior, expect } = pickOutcome(pick);
  let { gone } = result;
  if (prior && !dropped(prior, result)) {
    if (dropped(result, prior) || !prefer(result, prior)) return false;
    if (told && prior.told && told !== prior.told) gone = [...(gone ?? []), prior.told];
  }
  const [said, quote] = who === "person" ? [words, text] : [words, text].map(withoutMarks) as [string, string];
  const whole = who === "person" ? ownWords(source) : said;
  const stated = who === "person" ? verdict(expect, whole) : undefined;
  const saved: Actual = { text: around(said, quote, "..."), who, messageId, answerId, at, told, gone, asExpected: stated ?? asExpected };
  if (saved.text === said && whole !== said && !secretLike(whole) && source.text!.includes(whole)) saved.full = around(whole, said);
  pick.extra = pick.extra.filter((raw) => !raw.startsWith(ACTUAL));
  pick.extra.push(line(ACTUAL, saved));
  return true;
}

const bare = (text: string) => flat(text).replace(/^[-*•]\s+/, "").replace(/(?<![\s.,!。！])[\s.,!。！]+$/, "").toLowerCase();

/** Only the person's explicit comparison can overrule the card. */
function verdict(expect: string | undefined, message: string): boolean | undefined {
  if (!expect) return;
  const said = observation(message);
  if (!said || /[,，]$/.test(said)) return;
  const words = bare(said).replace(/^(?:yes|yep|yeah|네|예|응)[,.!]?\s+/, "").replace(/^it (?:was|is) /, "");
  const miss = /^(?:not as expected|예상과는? (?:달라요|달랐어요|다르네요?|다릅니다|달랐습니다))(?:$|\s*[,.:;!]\s)/.exec(words);
  if (miss) return words.includes(bare(expect)) ? undefined : false;
  const hit = /^(?:(?:it )?(?:works |worked )?as expected\b|예상대로 ?(?:예요|이에요|입니다|(?:잘 )?됐어요|되었어요)?|예상과 같(?:아요|네요|습니다))/.exec(words);
  if (!hit) return;
  const rest = words.slice(hit[0].length);
  if (!rest || rest.trim() === bare(expect)) return true;
  if (/^[,.:!]\s/.test(rest) && observation(rest.slice(1))) return true;
}

const marker = /\s*\((?:my pick|recommended|추천|내 선택)\)\s*/i;
export const optionLabel = (option: string) => flat(option.replace(marker, " ")).toLowerCase();

export function saveQuestion(pick: PickEntry, question: Message, answer: Message): void {
  const text = question.card?.expect;
  if (!text || !validExpectation(text) || !isAskUserCard(question) || question.role !== "bot") return;
  if (pick.questionId !== question.id || pick.messageId !== answer.id || question.at >= (answer.actedAt ?? answer.at)) return;
  const recommended = question.card!.options.filter((option) => marker.test(option));
  if (recommended.length !== 1 || optionLabel(pick.picked) !== optionLabel(recommended[0]!)) return;
  pick.extra.push(line(EXPECTED, { text, at: question.at, questionId: question.id }));
}

export function saveReport(pick: PickEntry, question: Message, source: Message | undefined): boolean {
  const report = question.card?.came;
  if (!report || !source || pick.questionId !== question.id || pick.messageId !== report.answerId) return false;
  const who = source.role === "user" ? "person" : "bot";
  if (who === "bot" && source.from?.botId !== question.from?.botId) return false;
  const { text, messageId, answerId, at: told, gone } = report;
  const asExpected = typeof report.asExpected === "boolean" ? report.asExpected : undefined;
  return savePickResult(pick, { text, messageId, answerId, at: source.actedAt ?? source.at, who, told, gone, asExpected }, source);
}
