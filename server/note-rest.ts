// memory/resting.md: the choices that stopped loading with every message, night by night, and the notes an older version moved to dreamed.md.
// A choice stays word for word in decisions.md; a list that does not read whole rests nothing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { DATA_DIR } from "./config.ts";
import type { Reach, RestItem } from "./note-rest-plan.ts";
import { bindsInWords, givesWay, NOTICE, onceOnly, onHold, pickShown, readPicks, touchedAt, tweaksShown, type PickEntry, type Said } from "./picks.ts";
import { canRecallChoice, choicePart, clean } from "./recall-row.ts";

export const RESTING_FILE = "resting.md";
/** The list, or a torn copy of it a night set aside. */
export const isRestingFile = (name: string) => /^resting(?:\.conflict-[0-9a-f]{8})?\.md$/.test(name);

/** mark: what a pick said when it was put to rest, as pickMark has it; for a note, the sha8 of the kept line above it. */
export type RestLine = RestItem & { back: boolean; mark: string };
export type RestNight = { runId: string; at: number; undoneAt?: number; lines: RestLine[] };

const HEAD = "# Resting notes\n\nChoices and small notes that no longer load with every message. Nothing is deleted: choices stay in memory/decisions.md, notes in memory/dreamed.md, and recall finds both. Wink writes this file; a choice the user changes loads again by itself.";
const END = "(end of list)";
const TIME = String.raw`(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC`;
const NIGHT = new RegExp(String.raw`^## ${TIME} \(run ([\w-]+)\)(?:, undone ${TIME})?$`);
const LINE = /^- (rests|loads again): (pick|note) (.+?) #([0-9a-f]{8}) \| (.*) \| (go-ahead|small-unused) \| last used (\d{4}-\d{2}-\d{2}|never)$/s;

/** A rule goes as "loads again", which an older version reads as no change. */
export const isHeld = (line: Pick<RestLine, "reach"> | undefined) => line?.reach !== undefined;
/** The rows an AI wrote, and their run. */
export const labelRun = (runId: string) => /-(?:choices|labels)$/.test(runId);

const sha8 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);
const plainLine = (line: string) => line.replace(/\r$/, "");
export const lineMark = (line: string | undefined) => (line === undefined ? "00000000" : sha8(plainLine(line)));
const stamp = (at: number) => `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const timeOf = (text: string) => Date.parse(`${text.replace(" ", "T")}Z`);
const keyOf = ({ kind, id }: Pick<RestLine, "kind" | "id">) => `${kind} ${id}`;
const order = (a: RestNight, b: RestNight) => a.at - b.at || (a.runId < b.runId ? -1 : 1);

/** Changes with every edit of the pick: a new choice, a tweak or a fresh tap. */
export const pickMark = ({ key, picked, tweaks, at }: PickEntry) => sha8(JSON.stringify([key, picked, tweaks, at ?? null]));

/** Stays whatever is changed about the answer later. */
export const cardMark = ({ key, picked }: PickEntry) => sha8(JSON.stringify([key, picked]));

// at most one part in this many of the choices, in characters, rests at once: past it replays and tests lost right answers
const REST_PARTS = 5;
const RULE_WORDS = /\b(?:never|always|must|rules?|don['’]?t|do not|shouldn['’]?t|should not|exclude(?:d)?|no\s+paid|not\s+only|stop\s+(?:testing|paying|asking|using|doing|showing|sending|running|scanning)|every\s*time|left out)\b|\bleave\b.{0,40}\bout\b|절대|항상|반드시|규칙|꼭|매번|금지|지\s*(?:마|말)|안\s*(?:돼|됨|된다)|해야\s*(?:해|함|한다|합니다)/i;
const DECLINED = /^(?:[-*+]\s+)?(?:no|leave|skip|drop it)\b/i;
const EXCLUDES = /\b(?:not|no|nor|none|nothing|nobody|without)\b|없이|말고|빼고|제외/i;
const POINTER = /\w\.md\b/i;
const HABIT = /\b(?:every|each|(?:mon|tues|wednes|thurs|fri|satur|sun)days|hourly|daily|nightly|weekly|monthly|whenever|by default|from now on|without asking)\b|매일|매주|매달|매시간|마다|모든|앞으로|언제나|기본으로|(?<![가-힣])늘(?![가-힣])|자동으로|알아서|묻지\s*말고/i;
const TALK = /\b(?:repl(?:y|ies)|answers?|tone|phrases?|sentences?|bullets?|em[- ]dash(?:es)?|(?:plain|simple|small) words|concise|terse|short|brief|preamble|takeaway|emojis?|formal|polite|speaks?|talks?|voice|in (?:english|korean))\b|말투|존댓말|반말|답변|대답|짧게|문장|영어로|한국어로/i;
const CONDITION = /\b(?:if|when|unless|until|except|only (?:after|for|with)|but not)\b|^(?:[-*+]\s+)?(?:before|after|once)\b|[하되으이라다우오가나]면[\s,]|때[는만에]?[\s,]|[가-힣]\s?시(?:에|에는)?[\s,]/i;
// "When does it run?" asks for a time, it sets no condition
const ASKED_CONDITION = /\b(?:if|unless|until|except|only (?:after|for|with)|but not)\b|[하되으이라다우오가나]면[\s,]/i;

/** The choice as the lists show it: its title, the answer and every correction. */
export const pickText = ({ key, picked, tweaks }: PickEntry) => [`${key}: ${picked}`, ...tweaks.map(({ said }) => said)].join(" + ");

/** What a session that was told the choice keeps of it: another wording has another mark. */
export const toldMark = (entry: PickEntry) => `pick:${entry.id} #${lineMark(pickText(entry))}`;

/** The parts of a choice a session holds, cleaned: from the prompt lines it has and the choices it was told. `newest`: its last change is among them, as the last. Today's `prompt` line reaches a session that holds an earlier wording. */
export function heldParts(entry: PickEntry, lines: ReadonlySet<string>, marks: ReadonlySet<string>, prompt: ReadonlySet<string>): { parts: ReadonlySet<string>; newest: boolean } {
  const parts = new Set<string>();
  let newest = false;
  for (let count = 0; count <= entry.tweaks.length; count++) {
    const now = count === entry.tweaks.length;
    const version = now ? entry : { ...entry, tweaks: entry.tweaks.slice(0, count) };
    const shown = pickShown(version, lines) ?? (now && parts.size ? pickShown(version, prompt) : undefined);
    const told = marks.has(toldMark(version));
    if (!shown && !told) continue;
    // field by field, for a line can cut one or leave it out, and a line that says 47B does not say 47
    for (const field of [...(shown?.fields ?? []), ...(told ? [entry.key, entry.picked, ...version.tweaks.map(({ said }) => said)] : [])]) parts.add(clean(field));
    // a change back to the first answer has its words elsewhere in the line: only the last change shown tells
    newest = now && (told || shown?.last === entry.tweaks.at(-1)?.said);
  }
  return { parts, newest };
}

/** Talk, conditions, habits, rules, pointers, exclusions, refusals, what is on hold and what recall withholds load every time, whether the question or the answer says so. */
export function staysAwake(entry: PickEntry): boolean {
  const answers = [entry.picked, ...entry.tweaks.map(({ said }) => said)];
  const all = [entry.asked ?? "", entry.key, ...answers];
  return !choicePart(answers.at(-1)!) || all.some((text) => RULE_WORDS.test(text) || HABIT.test(text) || TALK.test(text) || POINTER.test(text)) || /\bwording$/i.test(entry.key) ||
    [entry.asked ?? "", entry.key].some((text) => ASKED_CONDITION.test(text)) || DECLINED.test(entry.picked) || onHold(entry.picked) ||
    answers.some((text) => CONDITION.test(text) || EXCLUDES.test(text) || /\b(?:permission|while)\b/i.test(text));
}

const UNIT = "%|°\\p{L}?|(?:px|pt|r?em|ms|s|sec(?:ond)?s?|min(?:ute)?s?|h(?:ou)?rs?|days?|weeks?|months?|years?|kg|g|km|cm|mm|m|[kmgt]b|tokens?|words?|lines?|columns?|rows?|개|명|원|분|초|시간|일|주|달|번|줄|칸)(?!\\p{L})";
const UNIT_GAP = new RegExp(`(?<=\\d)\\s+(?=${UNIT})`, "giu");
const NUMBER = new RegExp(`(?:(?<![\\p{L}\\p{N}])[-+−~<>≤≥]\\s?)?\\p{Sc}?\\d(?:[\\d.,:/-]*\\d)?(?:${UNIT}|\\p{L}+)?`, "giu");
const QUOTED = /`[^`\n]+`|"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’|「[^」\n]+」/g;
const PATH = /[\\/@#_]|\.[a-z0-9]{1,5}$|^--?[a-z]/i;
const NAME = /(?<![\p{L}\p{N}])\p{L}*\p{Lu}[\p{L}\p{N}]*/gu;
const KOREAN_NAME = /(?<=(?:이름|성함|담당자?|대표|연락처)(?:은|는|:)? +)[가-힣]+(?=$|[.?!,;\n]| \+ )|(?<![가-힣])(?!아저씨)[가-힣]{2,}?(?= *(?:님|씨|선생님|담당은))/g;
const STARTS = /(?:^|[.?!:;+\n]\s+)["“‘*([\s]*$/;
const EDGES = /^["'`“‘([{«「『（]+|["'`”’)\]}»」』）,;:.!?。、，]+$/gu;
const evened = (text: string) => text.replace(UNIT_GAP, "").replace(/\s+/g, " ").toLowerCase();
const wholeText = (entry: PickEntry) => [entry.asked, pickText(entry)].filter(Boolean).join("\n");

/** Each number with its sign and unit, name, path, link, command and quote. A capital that starts a sentence is a name unless `common` has the word in lower case. */
function facts(text: string, common: ReadonlySet<string>): string[] {
  const even = text.replace(UNIT_GAP, "");
  const names = [...even.matchAll(NAME)].filter(({ 0: word, index }) => word !== "I" && !(common.has(word.toLowerCase()) && STARTS.test(even.slice(0, index)))).map(([word]) => word);
  names.push(...(even.match(KOREAN_NAME) ?? []));
  const found = [...(even.match(NUMBER) ?? []), ...(even.match(QUOTED) ?? []).map((quote) => quote.slice(1, -1)), ...even.split(/\s+/).map((token) => token.replace(EDGES, "")).filter((token) => PATH.test(token)), ...names];
  return [...new Set(found.map((fact) => evened(fact).trim()).filter(Boolean))];
}

// 8 is not said by 18, -8, 8 px or 08:30
const says = (text: string, fact: string) => text.includes(fact) && new RegExp(`(?<![\\p{L}\\p{N}+−~<>≤≥\\p{Sc}]|\\d[.,:/-]|(?:^|\\s)-)${fact.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?![\\p{L}\\p{N}%°]|[.,:/-]\\d)`, "u").test(text);

type Sheet = { entries: Map<string, PickEntry>; total: number; needs(entry: PickEntry): string[] | undefined; holders(fact: string): string[]; mark(id: string): string | undefined };
const sheets = new WeakMap<readonly PickEntry[], Sheet>();

const once = <K, V>(make: (key: K) => V) => {
  const made = new Map<K, V>();
  return (key: K): V => {
    if (!made.has(key)) made.set(key, make(key));
    return made.get(key)!;
  };
};

/** What mayRest reads of the choices themselves, the same whatever rests. needs: undefined for one that always loads. */
function sheetOf(current: readonly PickEntry[]): Sheet {
  const known = sheets.get(current);
  if (known) return known;
  const all = new Map(current.map((entry) => [entry.id, entry]));
  const entries = new Map([...all].filter(([, entry]) => !onceOnly(entry)));
  const texts = [...entries].map(([id, entry]) => [id, evened(pickText({ ...entry, tweaks: tweaksShown(entry) }))] as const);
  const common = new Set([...entries.values()].flatMap((entry) => wholeText(entry).match(/(?<![\p{L}\p{N}])\p{Ll}+(?![\p{L}\p{N}])/gu) ?? []));
  const sheet: Sheet = {
    entries, total: [...entries.values()].reduce((sum, entry) => sum + pickText(entry).length, 0),
    needs: once((entry) => (staysAwake(entry) ? undefined : facts(wholeText(entry), common))),
    holders: once((fact) => texts.filter(([, text]) => says(text, fact)).map(([id]) => id)),
    mark: once((id) => all.has(id) ? pickMark(all.get(id)!) : undefined),
  };
  sheets.set(current, sheet);
  return sheet;
}

/** Which of `wanted`, first come first, may rest together: none that always loads, none with a fact no awake choice says, and no more than their share. One that is too long ends it, or with `skip` is passed over. */
export function mayRest(current: readonly PickEntry[], wanted: readonly string[], skip = false): Set<string> {
  const { entries, total, needs: needsOf, holders } = sheetOf(current);
  const needs = new Set<string>();
  const away = new Set<string>();
  let used = 0;
  for (const id of wanted) {
    const entry = entries.get(id);
    const own = entry && !away.has(id) ? needsOf(entry) : undefined;
    if (!entry || !own) continue;
    const size = pickText(entry).length;
    if ((used + size) * REST_PARTS > total) {
      if (skip) continue;
      break;
    }
    // what already rests may lean on this one
    if (![...needs, ...own].every((fact) => holders(fact).some((each) => each !== id && !away.has(each)))) continue;
    for (const fact of own) needs.add(fact);
    used += size;
    away.add(id);
  }
  return away;
}

const modeFileSchema = z.object({ bots: z.record(z.string(), z.unknown()) });

/** Every bot but one dream-live.json sets to something else than "live"; a file that does not parse may hold such a bot, so then none is. */
export function dreamsLive(botId: string, dataDir = DATA_DIR): boolean {
  try {
    return (modeFileSchema.parse(JSON.parse(readFileSync(join(dataDir, "dream-live.json"), "utf8"))).bots[botId] ?? "live") === "live";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

const keysOf = (keys: readonly string[] = []) => keys.map((key) => key.replace(/[\s;|[\]<>]+/g, " ").trim()).filter((key) => key && key.length <= 40).slice(0, 10);

export function renderResting(nights: readonly RestNight[]): string {
  const keys = restedKeys(nights);
  const later = ({ id }: RestLine) => (keys.get(id)?.by ? ` | answered again ${keys.get(id)!.by}` : "");
  const blocks = [...nights].sort(order).map(({ runId, at, undoneAt, lines }) => [
    `## ${stamp(at)} (run ${runId})${undoneAt === undefined ? "" : `, undone ${stamp(undoneAt)}`}`,
    ...lines.map((line) => `- ${line.back ? "loads again" : "rests"}: ${keyOf(line)} #${line.mark} | ${line.text.replace(/[\r\n]+/g, " ")}${later(line)}${line.ends?.length ? " | instead of " + line.ends.join(", ") : ""}${line.reach ? " | " + line.reach : ""}${line.about && keysOf(line.keys).length ? " | also said " + keysOf(line.keys).join("; ") : ""}${line.about ? " | about " + line.about : ""} | ${line.why} | last used ${line.lastUsed ?? "never"}`),
  ].join("\n"));
  return `${[HEAD, ...blocks, END].join("\n\n")}\n`;
}

/** Every night and item the text still holds; whole: nothing in it is cut or unknown. */
export function salvageResting(text: string): { nights: RestNight[]; whole: boolean } {
  const rows = text.trimEnd().split("\n").map(plainLine);
  let whole = rows[0] === HEAD.split("\n")[0] && rows.at(-1) === END;
  if (rows.at(-1) === END) rows.pop();
  const nights: RestNight[] = [];
  for (const row of rows) {
    const night = NIGHT.exec(row);
    const line = night ? null : LINE.exec(row);
    if (night && !Number.isNaN(timeOf(night[1]!))) {
      nights.push({ runId: night[2]!, at: timeOf(night[1]!), ...(night[3] ? { undoneAt: timeOf(night[3]) } : {}), lines: [] });
    } else if (line && nights.length) {
      const [, verb, kind, id, mark, said, why, used] = line;
      const last = nights.at(-1)!;
      // Older readers keep the topic in the free text of the row, including across a sync.
      const topic = labelRun(last.runId) && kind === "pick" ? / \| about ([^|\[\]<>]+)$/.exec(said!) : null;
      const before = topic ? said!.slice(0, topic.index) : said!;
      const also = topic ? / \| also said ([^|]+)$/.exec(before) : null;
      const own = topic ? /(?: \| instead of (\d{4}-[^|]+?))?(?: \| (guard|always))?$/.exec(also ? before.slice(0, also.index) : before)! : null;
      const text = (own ? own.input.slice(0, own.index) : before).replace(/ \| answered again \d{4}-\d{2}-\d{2}[^|]*$/, "");
      last.lines.push({ back: verb !== "rests", kind: kind as RestItem["kind"], id: id!, mark: mark!, text, ...(topic ? { about: topic[1] } : {}), ...(own?.[2] ? { reach: own[2] as Reach } : {}), ...(also ? { keys: keysOf(also[1]!.split(";")) } : {}), ...(own?.[1] ? { ends: own[1].split(", ") } : {}), why: why as RestItem["why"], ...(used === "never" ? {} : { lastUsed: used }) });
    } else if (row.trim() && (nights.length || /^\W*(?:- |## )/.test(row))) whole = false;
  }
  return { nights: nights.sort(order), whole };
}

/** The nights on the list; null for a list that is torn or not one, which rests nothing. */
export function parseResting(text: string): RestNight[] | null {
  const { nights, whole } = salvageResting(text);
  return whole ? nights : null;
}

/** Two PCs' lists as one: every night, every item, and a night either PC undid stays undone. With a torn one it stays torn, as the cut may have taken a line that loads again; an empty one is a list a PC deleted. */
export function mergeResting(a: string, b: string): string {
  const merged = new Map<string, RestNight>();
  const sides = [a, b].filter(Boolean).sort().map(salvageResting);
  for (const night of sides.flatMap(({ nights }) => nights)) {
    const other = merged.get(night.runId);
    const undone = [other?.undoneAt, night.undoneAt].filter((at) => at !== undefined);
    const lines = new Map([...(other?.lines ?? []), ...night.lines].map((line) => [
      line.about ? JSON.stringify([line.id, line.mark, line.reach]) : JSON.stringify(line), line,
    ]));
    merged.set(night.runId, { runId: night.runId, at: Math.min(other?.at ?? Infinity, night.at), ...(undone.length ? { undoneAt: Math.min(...undone) } : {}), lines: [...lines.values()] });
  }
  const text = renderResting([...merged.values()]);
  return sides.every(({ whole }) => whole) ? text : text.slice(0, -END.length - 1);
}

/** whole: brought back, so it stands in front; as before: an Undo left what an older version's night said. No later label takes either. */
type Kept = "whole" | "as before";
const firmOf = ({ reach }: Pick<RestLine, "reach">) => (reach === "guard" ? 2 : reach ? 1 : 0);

/** What the list says of each item now, with the newest last use any row names, as two PCs may know different ones. undone: a person undid its return, which answers all that was said before that night. kept: a person put it back by undoing its night, so no later night takes it. Of two labels for the same words the firmer one counts. */
export function standing(nights: readonly RestNight[]): Map<string, RestLine & { kept?: Kept }> {
  const map = new Map<string, RestLine & { kept?: Kept }>();
  const seen = new Map<string, Pick<RestItem, "lastUsed" | "undone">>();
  for (const { at, lines, undoneAt } of nights) for (const line of lines) {
    const key = keyOf(line);
    const previous = map.get(key);
    if (previous?.about && (!line.about || previous.kept)) continue;
    const before = previous?.mark === line.mark ? previous : undefined;
    if (line.about) {
      if (undoneAt === undefined) map.set(key, before?.about && firmOf(before) > firmOf(line) ? before : line);
      else if (before && !before.back && !before.about) map.set(key, { ...before, about: line.about, kept: "as before" });
      else if (!before?.about) map.set(key, { ...line, back: true, kept: "whole" });
      continue;
    }
    const known = seen.get(key) ?? {};
    // a clock that ran ahead files a return later than its Undo
    if (line.back && undoneAt !== undefined) known.undone = Math.min(at, undoneAt);
    else if (line.lastUsed && line.lastUsed > (known.lastUsed ?? "")) known.lastUsed = line.lastUsed;
    seen.set(key, known);
    if (undoneAt === undefined) map.set(key, line.back && previous?.kept ? { ...line, kept: "whole" } : line);
    else if (!line.back && (!previous || previous.back)) map.set(key, { ...line, back: true, kept: "whole" });
  }
  for (const [key, line] of map) map.set(key, { ...line, ...seen.get(key) });
  return map;
}

const END_OF = /^(.+) #([0-9a-f]{8})$/;
/** Each link an answer that counts has to an earlier one, the earliest answer first. */
export const endings = (rows: Iterable<RestLine & { kept?: Kept }>) => [...rows].filter(({ kept, ends }) => !kept && ends).sort((a, b) => (a.id < b.id ? -1 : 1))
  .flatMap(({ id, ends }) => ends!.flatMap((end) => { const [, old, mark] = END_OF.exec(end) ?? []; return old ? [{ id, old, mark: mark! }] : []; }));

/** The subject, the other words and the later answer (`by`) of each choice with a label, by its id, also of those still in front. */
export const restedKeys = (nights: readonly RestNight[]): Map<string, { topic: string; keys: readonly string[]; by?: string }> => {
  const rows = [...standing(nights).values()].filter(({ kind, back, about, reach }) => kind === "pick" && about && (!back || reach));
  const by = new Map(endings(rows).map(({ id, old }) => [old, id]));
  return new Map(rows.map(({ id, about, keys = [] }) => [id, { topic: about!, keys, ...(by.has(id) ? { by: by.get(id) } : {}) }]));
};

/** Answers two PCs gave in one minute get new numbers when they meet. */
export function placer(entries: readonly PickEntry[]) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const minuteOf = (id: string) => id.replace(/ \(\d+\)$/, "");
  return (id: string, is: (entry: PickEntry) => boolean) => {
    const entry = byId.get(id);
    return !entry || is(entry) ? id : entries.find((each) => minuteOf(each.id) === minuteOf(id) && is(each))?.id ?? id;
  };
}

const asItem = ({ back: _back, mark: _mark, kept: _kept, ...item }: RestLine & { kept?: Kept }): RestItem => item;

/** The same note whatever day it was noted; every sign counts, as C# is not C++. */
export const restNoteKey = (line: string) => plainLine(line).replace(/\s*\(noted \d{4}-\d{2}-\d{2}\)\s*$/, "").trimEnd();

/** What is on the list and does not load: a choice the person changed does, and a note that stands in MEMORY.md. */
export function restingItems(timeline: string | null, memory: string, nights: readonly RestNight[]): RestItem[] {
  const picks = restingPicks(timeline, nights);
  const loads = new Set(memory.split("\n").map(restNoteKey));
  return [...standing(nights).values()].filter((line) => (line.kind === "note" ? !line.back && !loads.has(restNoteKey(line.text)) : (!line.back || isHeld(line)) && picks.has(line.id))).map(asItem);
}

/** The list is read by time, so a clock set right must not put a new night before an older one. */
export const nextNightAt = (nights: readonly RestNight[], now: number) => Math.max(now, (nights.at(-1)?.at ?? 0) + 1000);

/** The list with these items back, now. */
export const backNow = (nights: readonly RestNight[], lines: readonly RestLine[], now: number): RestNight[] =>
  [...nights, { runId: sha8(JSON.stringify([now, lines.map(keyOf)])), at: nextNightAt(nights, now), lines: lines.map((line) => ({ ...line, back: true })) }];

const GONE = "-gone";
const LOST = "-lost";
/** A night's rows, not ones the sync wrote to set the list right. */
export const isNight = ({ runId }: Pick<RestNight, "runId">) => !runId.endsWith(GONE) && !runId.endsWith(LOST);

/** The notes somebody took out of MEMORY.md since they last rested. */
export function goneNotes(nights: readonly RestNight[]): Map<string, string> {
  const gone = new Map<string, string>();
  for (const { runId, undoneAt, lines } of nights) for (const line of lines) {
    if (runId.endsWith(GONE)) gone.set(keyOf(line), line.text);
    else if (!line.back && undoneAt === undefined) gone.delete(keyOf(line));
  }
  return gone;
}

/** The list where a corrected note is gone for good and one that stayed in MEMORY.md loads. Removing a row alone would let an older copy of the list bring it back. */
export function retireCorrected(text: string, corrected: ReadonlySet<string>, now: number, stayed: ReadonlySet<string> = new Set()): string {
  let nights = parseResting(text);
  if (!nights) return text;
  const gone = goneNotes(nights);
  const notes = [...standing(nights).values()].filter((line) => line.kind === "note");
  const retired = notes.filter((line) => corrected.has(line.text) && !gone.has(keyOf(line)));
  const loaded = notes.filter((line) => !line.back && !corrected.has(line.text) && stayed.has(line.text));
  if (loaded.length) nights = backNow(nights, loaded, now);
  if (retired.length) nights = backNow(nights, retired, now).map((night, i, all) => (i === all.length - 1 ? { ...night, runId: `${night.runId}${GONE}` } : night));
  return retired.length || loaded.length ? renderResting(nights) : text;
}

// What a note is about: its words up to the colon, not a time, a link or a drive.
const topicOf = (text: string) => /^(.+?):(?=\s|$)/.exec(text)?.[1];

/** The list where a note that should load, is in none of these files and was taken out by nobody rests again. A note about the same thing took its place, unless both stand in one of the `copies` the files were made from. */
export function restLost(text: string, files: readonly string[], copies: readonly string[] = []): string {
  const nights = parseResting(text);
  const last = nights?.at(-1);
  if (!nights || !last) return text;
  const gone = goneNotes(nights);
  const rowsOf = (file: string) => file.split("\n").map(restNoteKey);
  const rows = files.flatMap(rowsOf);
  const here = new Set(rows);
  const replaced = (note: string) => {
    const topic = topicOf(note);
    const alike = topic === undefined ? [] : rows.filter((row) => topicOf(row) === topic);
    if (!alike.length) return false;
    const beside = new Set(copies.map(rowsOf).filter((copy) => copy.includes(note)).flat());
    return alike.some((row) => !beside.has(row));
  };
  const lost = [...standing(nights).values()]
    .filter((line) => line.back && line.kind === "note" && !gone.has(keyOf(line)) && !here.has(restNoteKey(line.text)) && !replaced(restNoteKey(line.text)))
    .map(({ kept: _kept, ...line }) => ({ ...line, back: false }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return lost.length ? renderResting([...nights, { runId: `${sha8(JSON.stringify([last.runId, last.at, lost.map(keyOf)]))}${LOST}`, at: last.at + 1000, lines: lost }]) : text;
}

export const standingOf = (map: ReturnType<typeof standing>, item: Pick<RestLine, "kind" | "id">) => map.get(keyOf(item));

const recalled = new Map<string, boolean>();
/** What `canRecallChoice` says, worked out once for each wording. */
const recalls = (entry: PickEntry) => {
  const key = JSON.stringify(entry);
  const known = recalled.get(key) ?? canRecallChoice(entry);
  recalled.set(key, known);
  return known;
};

const worked = new WeakMap<readonly RestNight[], { timeline: string | null; away: Set<string> }>();

/** With a running session's `delivered`, what only made room stays as that text has it: what it does not show and is no newer than what it shows was away then. */
export function restingPicks(timeline: string | null, nights: readonly RestNight[], delivered?: string, changes = false): Set<string> & { notice?: string; fades?: Set<string>; cuts?: Map<string, string> } {
  if (delivered !== undefined) {
    const notice = NOTICE.exec(delivered);
    const old = /^\[\d+ older choices? rests? in memory\/decisions\.md\./m.test(delivered);
    const held: ReturnType<typeof restingPicks> = new Set();
    if (!notice && !old) return Object.assign(held, { notice: "" });
    const told = new Set(delivered.split("\n"));
    const cuts = new Map<string, string>();
    const rows = new Map(nights.flatMap(({ lines }) => lines.map((line) => [line.id, line])));
    // an older version also put away what is newer than all it left in front
    const laid = new Set(old ? nights.flatMap(({ runId, lines }) => (labelRun(runId) ? [] : lines.filter(({ back }) => !back).map(({ id }) => id))) : []);
    const picks = readPicks(timeline).filter((entry) => !onceOnly(entry)).map((entry) => ({ entry, shown: pickShown(entry, told) }));
    const last = Math.max(...picks.map(({ entry, shown }) => (shown ? touchedAt(entry) : -Infinity)));
    const unseen: string[] = [];
    for (const { entry, shown } of picks) {
      if (shown?.cut) cuts.set(entry.id, shown.cut);
      if (rows.get(entry.id)?.mark !== pickMark(entry)) continue;
      if (!shown && (laid.has(entry.id) || touchedAt(entry) <= last)) unseen.push(entry.id);
      else if (shown && changes && entry.tweaks.length > 0 && !shown.last && !shown.cut) held.add(entry.id);
    }
    // in a small window some are missing only for want of room, and the first to leave were the ones away
    const count = notice ? Number(notice[2]) : Infinity;
    const gone = unseen.length > count ? [...new Set([...restingPicks(timeline, nights), ...unseen])].filter((id) => unseen.includes(id)) : unseen;
    for (const id of gone.slice(0, count)) held.add(id);
    return old ? held : Object.assign(held, { notice: "\n" + notice![0], cuts });
  }
  const known = worked.get(nights);
  if (known && known.timeline === timeline) return known.away;
  const picks = readPicks(timeline);
  const rows = standing(nights);
  // what an older version put away stays away until a night sorts it
  const older = [...rows.values()].some(({ about, back }) => !about && !back);
  const away: ReturnType<typeof restingPicks> = older ? mayRest(picks, restRows(picks, nights).filter((id) => !rows.get(`pick ${id}`)?.about)) : new Set();
  const said = new Map<string, Said>();
  const place = placer(picks);
  const here = new Set(picks.filter((entry) => !onceOnly(entry)).map(({ id }) => id));
  for (const entry of rows.size ? [...picks].sort((a, b) => touchedAt(a) - touchedAt(b)) : []) {
    const row = rows.get(`pick ${entry.id}`);
    if (!row?.about || !row.keys?.length || row.kept || row.mark !== pickMark(entry) || (row.back && !isHeld(row)) || !recalls(entry)) continue;
    const olds = (row.ends ?? []).flatMap((end) => { const [, id, mark] = END_OF.exec(end) ?? []; return id ? [place(id, (each) => cardMark(each) === mark)] : []; });
    for (const id of olds) if (said.has(id)) said.get(id)!.ended = true;
    // a newer answer stays as long as the one it took the place of, for good beside one that never leaves
    if (olds.some((id) => here.has(id) && !said.has(id))) continue;
    said.set(entry.id, { name: row.about, firm: Math.max(bindsInWords(entry) ? 2 : firmOf(row), ...olds.flatMap((id) => said.get(id)?.firm ?? [])) });
  }
  if (said.size) {
    const gone = givesWay(timeline!, said, away);
    if (gone) Object.assign(away, { notice: gone.notice || (away.size ? undefined : ""), cuts: gone.cuts });
    for (const id of gone?.ids ?? []) away.add(id);
    Object.assign(away, { fades: new Set([...said].flatMap(([id, { firm }]) => (!firm && !away.has(id) ? [id] : []))) });
  }
  worked.set(nights, { timeline, away });
  return away;
}

/** Each item no row after its last rest brought back, with that row's mark, the first to rest first. */
export function listedAsResting(nights: readonly RestNight[], kind: RestItem["kind"]): Map<string, string> {
  const rests = new Map<string, string>();
  for (const { lines, undoneAt } of nights) for (const line of undoneAt === undefined ? lines : []) {
    if (line.kind !== kind) continue;
    if (line.back) rests.delete(line.id);
    else rests.set(line.id, line.mark);
  }
  return rests;
}

/** The ids the list has as resting in the words they have now, the first to rest first. */
function restRows(picks: readonly PickEntry[], nights: readonly RestNight[]): string[] {
  const { mark } = sheetOf(picks);
  return [...listedAsResting(nights, "pick")].filter(([id, said]) => mark(id) === said).map(([id]) => id);
}

/** The rows that say a current choice rests while it loads, or while `busy` says a routine works by it. */
export function idleRows(timeline: string | null, nights: readonly RestNight[], busy: (line: RestLine) => boolean): RestLine[] {
  const rows = [...standing(nights).values()].filter((line) => line.kind === "pick" && !line.back && !line.about);
  if (!rows.length) return [];
  const away = restingPicks(timeline, nights);
  const listed = new Set(restRows(readPicks(timeline), nights));
  return rows.filter((line) => listed.has(line.id) && (!away.has(line.id) || busy(line)));
}

/** What a new chat loads and a running session, holding `delivered`, keeps out; `notesEnabled` off, everything loads. */
export function returnedItems(timeline: string | null, nights: readonly RestNight[], delivered: string, notesEnabled = true): RestItem[] {
  const away = notesEnabled ? restingPicks(timeline, nights) : new Set<string>();
  const held = restingPicks(timeline, nights, delivered, true);
  return [...standing(nights).values()].filter(({ kind, id }) => kind === "pick" && held.has(id) && !away.has(id)).map(asItem);
}
