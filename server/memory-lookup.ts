// Automatic recall: rested choices and up to 2 matching rows from the bot's
// own memory, notes and parked asks ride in the turn text, with the 2 best of
// their lines where those rows leave them out. On for every bot unless
// lookup-bots.json exists, which then lists the bots it stays on for; a bot
// left off still looks up the Import Memory lines past what every prompt
// carries, and its own import's. The index is rebuilt after a reply settles or
// an import lands, never at send.
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { latestTaskAsks } from "../shared/task-ask-list.ts";
import { aboutYouFile, aboutYouPastTheCut, botImportFile, botImportPastTheCut } from "./about-you.ts";
import { DREAMED_FILE } from "./dream-archive.ts";
import { datesIn, localDay, newestOf, noteKey } from "./memory-desk.ts";
import { secretLike, userTyping, withoutBlocks } from "./memory-pass.ts";
import { memoryTopicNames } from "./memory-topics.ts";
import { cardMark, dreamsLive, endings, heldParts, isRestingFile, parseResting, placer, RESTING_FILE, standing, toldMark, type RestNight } from "./note-rest.ts";
import { currentOnly, parseTimeline, PICKS_FILE, pickShown, shownPicks, startsEntry, touchedAt, tweaksShown, type PickEntry } from "./picks.ts";
import { asksOf, canRecallChoice, choicePart, choiceParts, choiceTerms, choiceText, choiceWord, clean, hiddenFromRecall, RECALL_HEADER, skipped, withoutParticle, words } from "./recall-row.ts";
import { redactSecretsInText } from "./redact.ts";
import { appendRotatingLog } from "./rotating-log.ts";
import { parseJson } from "./schema.ts";
import { isOpenAsk, type TaskAsk } from "./task-asks.ts";
import { viewTaskState } from "./task-view.ts";
import { DONE_LOG, IMPORT_FILE, loadMemory, memoryFileRaw, memorySystemPrompt, PARKED_COPY, picksPrompt, readMemoryTopic, readOptionalMemoryTopic, workspaceDir, type LoadedMemory, type MemoryShare } from "./workspace.ts";

// Its own file: bots.json and profile-sync.json are parsed strictly by older builds.
const PICKS_SOURCE = `memory/${PICKS_FILE}`;
const ABOUT_YOU_SOURCE = "Import Memory";
const IMPORT_SOURCE = `memory/${IMPORT_FILE}`;
const ASKS_SOURCE = "parked asks";
const FLAG_FILE = "lookup-bots.json";
const LOG_FILE = "lookup-log.jsonl";
const LOG_MAX_BYTES = 1024 * 1024;
export { RECALL_HEADER };

const BUDGET_MS = 25;
const MAX_ROWS = 2;
const MAX_CHARS = 1_400;
const PIECE_MAX = 700;
const MAX_CORPUS_BYTES = 2 * 1024 * 1024;
const MAX_TERMS = 8;
// longer than any word worth finding, and the shape of an undetected key
const MAX_WORD = 32;
const HIT_LIMIT = 30;
const NEAR_WORDS = 10;
const MIN_COVER = 0.5;
const RARE_IDF = 3;
const CHOICE_RARITY = RARE_IDF;
const CHOICE_PLACES = 10;
const CHOICE_SOURCE = "choice";
const TITLE_CHARS = 140;
// the note-taker's paragraph limits
const PARAGRAPH_CHARS = 400;
const PARAGRAPH_LINES = 6;
const YIELD_EVERY = 200;
// reading a line costs far less than indexing a row
const PARSE_YIELD_EVERY = 1_000;
// past this many postings the search is cheaper than ruling it out
const SCAN_POSTINGS = 2_000;
// copies kept for undo: their lines were taken out of memory on purpose
const BACKUP = /^(?:MEMORY-(?:pre|full)-|pre-drift-fix-)|-history/i;
const DEADLINE_EVERY = 256;
// a label that names no topic: two rules under it are two rules, never an old and a new value
const RULE_LABEL = /^(?:always|never|rule|note|important|remember|warning|항상|절대|규칙|주의|참고)$/i;

const CHOICE_ASK = /\b(?:decisions?|decide[ds]?|agreed|chose|choose|pick(?:ed)?|settled|specs?|remind)\b[^?]*\?|[가-힣][?？]|정했|골랐|알려|적어|써\s*줘|부탁/i;
// words that make a row a standing rule, on in force beside a newer row under its label
const STANDING = /(?<![\p{L}\p{N}])(?:never|always|must|do not|don['’]?t|without|only)(?![\p{L}\p{N}])|항상|절대|반드시|금지|마세요|말 것/iu;
const ORDER = "(?:keep|use|put|store|leave|avoid|make|ensure|send|wrap|pack|check|ask|write|add|call|treat|follow)";
const ORDER_WORD = new RegExp(`^${ORDER}$`, "i");
const INSTRUCTS = new RegExp(`^(?:[-*]\\s+)?(?:[^:]{2,60}:\\s+)?${ORDER}\\s|(?:세요|십시오|해\\s?줘|할 것)[.!]?(?:\\s*\\(noted [\\d-]+\\))?$`, "iu");
const RULE_WORD = /^(?:never|always|must|don['’]?t|without|only|항상|절대|반드시|금지|마세요)$/i;

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

export type NoteFile = { source: string; tier: 0 | 1; text: string; mtime: number; firstLine?: number };
// order: what decides the newest row of a topic, the date unless the row carries its own entry stamp
// loaded: the prompt already carries it, line: as that has it; section: which heading of its file it stands under, since two can be called alike
// label: the words of its own title, asks: the question words among them
// choice: a whole choice as one row; of: a line of one as a row of its own, and that choice unless the line or its newest words are withheld
type Piece = { section: number; key: string; ref: string; source: string; tier: 0 | 1; date: string; order: string; topic: string; title: string[]; label: string[]; asks: string[]; text: string; tokens: string[]; loaded: boolean; line?: string; choice?: { entry: PickEntry; name: string; fields: string[]; current: string }; of?: ChoiceLine & { row?: Piece } };
/** field: the words of the whole line; part: those of them a piece holds. */
type ChoiceLine = { field: string; part: string };
/** parts: of a choice, the ones its text sends; told: with them the session holds its name, its answer and every change; within: the choice in less room, and `must` in it whatever the room. */
export type RecallHit = Piece & { score: number; parts?: string[]; told?: boolean; within?: (max: number, must?: readonly ChoiceLine[]) => RecallHit[] };
/** asks: the question words some title holds. They count for such a row and never against another. */
type Terms = { list: string[]; groups: string[][]; asks: string[]; choice?: boolean };
type RecallContext = {
  recent?: readonly string[];
  file?: string;
  shared?: ReadonlySet<string>;
  maxPicks?: number;
  steer?: string[];
  indexed?: (nights: RestNight[], sent: readonly string[]) => void;
};

export interface RecallIndex {
  choices?: Awaited<ReturnType<typeof choiceSearch>>;
  /** extra: text whose words count only when the notes have them */
  terms(query: string, expired?: () => boolean, extra?: string): Terms;
  /** false when no row could pass the gate: fewer than two words in the notes, none rare, or too little of the message covered */
  possible(terms: Terms): boolean;
  hits(terms: Terms): RecallHit[];
  /** A loose title match can recover a missing answer, never just the options it beat. */
  matches(terms: Terms, hits: RecallHit[], held?: (row: Piece) => boolean): RecallHit[];
  /** Those of them the chat does not hold. told: the prompt this session holds, for one that does not hold today's; marks: the choices it was told since; rows: what recall sent it */
  gate(terms: Terms, hits: RecallHit[], told?: string, marks?: ReadonlySet<string>, rows?: ReadonlySet<string>): RecallHit[];
  /** The same notes with every line of a choice as a row of its own, the way 1.0.355 searched them; this index when there is no choice. */
  lines: RecallIndex;
  close(): void;
}

function rowDate(text: string, mtime: number): string {
  const modified = localDay(mtime);
  return newestOf(datesIn(text, modified)) || modified;
}

const isDoneLog = (source: string) => DONE_LOG.test(source.replace(/^memory\//, ""));
// a done-log entry's own stamp, right after its status: "- Ask A1 (chat 63796fef): done 2026-12-04 15:00 — ..."
const ENTRY_STAMP = /^[^—]*?\b(20\d{2}-\d{2}-\d{2}) (\d{2}:\d{2})\b/;

const ASK_LINE = /^(- Ask [^:]{1,60}: [^—]*?) — (.*)$/;
function doneHead(line: string): string {
  const match = ASK_LINE.exec(line);
  if (!match) return "";
  let ask = match[2]!.split(` — owner's last message: "`)[0]!;
  // the ref is the last bracketed part
  for (let at = ask.length - 1, depth = 0; ask.endsWith(")") && at >= 0; at--) {
    if (ask[at] === ")") depth++;
    else if (ask[at] === "(" && !--depth) {
      ask = ask.slice(0, at).trimEnd();
      break;
    }
  }
  const head = `${match[1]} — ${ask}`;
  return !hiddenFromRecall(head) ? head : !hiddenFromRecall(match[1]!) ? match[1]! : "";
}

function firstCell(text: string): string {
  const cells = text.replace(/^[-*]\s+/, "").split("|").map((cell) => cell.trim()).filter(Boolean);
  return (/^\d+$/.test(cells[0] ?? "") ? cells[1] : cells[0]) ?? "";
}

function piecesOf(text: string): string[] {
  if (text.length <= PIECE_MAX) return [text];
  const head = text.slice(0, 80).replace(/\s+\S*$/, "");
  const room = PIECE_MAX - head.length - " ... ".length;
  const parts: string[] = [];
  let current = "";
  for (const sentence of text.split(/(?<=[.;!?|])\s+/)) {
    for (let at = 0; at < sentence.length; at += room) {
      const chunk = sentence.slice(at, at + room);
      if (current && current.length + chunk.length + 1 > room) {
        parts.push(current);
        current = "";
      }
      current += (current ? " " : "") + chunk;
    }
  }
  if (current) parts.push(current);
  return parts.map((part, index) => (index ? `${head} ... ${part}` : part));
}

const startOf = (text: string) => piecesOf(text)[0]!;

/** A choice is one row: the words of a message are rarely all in its topic, its answer or a tweak alone. An entry with no answer is none, and its lines stay rows of their own. */
function choiceRow(entry: PickEntry, tier: 0 | 1): Piece[] | undefined {
  const { id, key, picked, tweaks, asked = "", said = "", over, files, picture, extra } = entry;
  const newest = tweaks.at(-1)?.said ?? picked;
  if (!newest) return undefined;
  const current = choicePart(newest);
  // with its newest words withheld, only the old ones would be left
  if (!current) return [];
  const name = choicePart(`${key}: ${picked}`) && clean(key);
  const fields = [...new Set([name && clean(picked), ...[...tweaks.map((tweak) => tweak.said).reverse(), said, asked, ...(over.length ? [`Over: ${over.join("; ")}`] : []), picture?.caption ?? "", ...files, ...extra].map(choicePart)])].filter(Boolean);
  const text = [name, fields.join(" | ")].filter(Boolean).join(": ");
  const tokens = words(text);
  const label = words(name);
  const topic = `${PICKS_SOURCE}\0${id} ${key}`;
  const date = (tweaks.at(-1)?.at ?? id).slice(0, 10);
  return [{ section: 0, key: `${topic}\0${tweaks.length}`, ref: `${PICKS_SOURCE}:${id}`, source: PICKS_SOURCE, tier, date, order: date, topic, title: tokens, label, asks: asksOf(label), text, tokens, loaded: false, choice: { entry, name, fields, current } }];
}

const promptLines = (text: string): ReadonlySet<string> => new Set(text.split("\n").map((line) => line.trim()));

const partRow = (topic: string, part: string) => `${topic}\0part\0${part}`;

// a line of a choice without its field name and quotes
function bare(line: string): string {
  const quoted = /^- (?:Said|Tweak [\d-]{10} [^"]{5,12}): "/.exec(line);
  const text = quoted ? line.slice(quoted[0].length).replace(/"$/, "") : line.replace(/^- (?:(?:Picked|Asked): ?)?/, "");
  return text.replace(/^[\s|]+|[\s|]+$/g, "");
}

/** A choice as it is sent, less every part `has` finds in the session: its topic, its newest change whole and named, then what the message asked for beyond the title, its answer, what only shares the title, and the rest of a short one the session holds nothing of. What `must` go out and is not in there yet follows, alone when there is no room. */
function sentChoice(hit: RecallHit, { entry, name, fields, current }: NonNullable<Piece["choice"]>, newest: boolean, has: (field: string, part?: string) => boolean, asked: (word: string) => number, max = MAX_CHARS, must: readonly ChoiceLine[] = []): RecallHit[] {
  const groups = (text: string) => words(text).reduce((bits, word) => bits | asked(word), 0);
  const title = groups(name);
  const own = (text: string) => (groups(text) & ~title).toString(2).replaceAll("0", "").length;
  const head = name.slice(0, 80);
  const changed = entry.tweaks.length > 0;
  const texts = max && changed && !newest ? [`latest change: ${current}`] : [];
  const parts = texts.length ? [current] : [];
  const left = fields.filter((field) => !parts.includes(field) && !has(field));
  const whole = !newest && !fields.some((field) => has(field)) && hit.text.length <= Math.min(PIECE_MAX, max);
  // a row without the newest change says so first
  const label = (field: string) => (!changed ? "" : field === current ? "latest change: " : newest ? (texts.length ? "" : "earlier: ") : name && field === fields[0] ? "picked: " : "");
  let used = (head && `${head}: `).length + texts.join().length;
  // an answer that takes most of the room goes behind what was asked for
  const answer = newest ? [] : left.filter((field) => field === fields[0]);
  const late = answer.some((each) => each.length * 2 > PIECE_MAX - used);
  const wanted = left.filter((field) => groups(field) && !answer.includes(field)).sort((a, b) => own(b) - own(a));
  for (const field of whole ? left : [...(late ? [] : answer), ...wanted.filter(own), ...(late ? answer : []), ...wanted.filter((each) => !own(each))]) {
    const named = label(field);
    const free = (own(field) ? max : Math.min(PIECE_MAX, max)) - used - named.length - " | ...  ...".length;
    if (field.length > free && free < 40) continue;
    const first = field.length > free ? [...field.matchAll(/\S+/g)].find(({ 0: chunk }) => (own(field) ? own(chunk) : groups(chunk)))?.index ?? 0 : 0;
    const from = Math.max(0, Math.min(first - 40, field.length - free));
    const part = field.slice(from, from + free);
    if (has(field, part)) continue;
    texts.push(`${named}${from ? "... " : ""}${part}${from + free < field.length ? " ..." : ""}`);
    parts.push(part);
    used += texts.at(-1)!.length + " | ".length;
  }
  for (const { field, part } of must) {
    if (parts.includes(field) || parts.includes(part) || has(field, part)) continue;
    const cut = parts.findIndex((each) => !fields.includes(each) && part.includes(each));
    if (cut >= 0) {
      parts.splice(cut, 1);
      texts.splice(cut, 1);
    }
    texts.push(`${label(field)}${part}${part !== field && field.startsWith(part) ? " ..." : ""}`);
    parts.push(part);
  }
  const told = name !== "" && [entry.picked, ...entry.tweaks.map(({ said }) => said)].map(choicePart).every((part) => part && (parts.includes(part) || has(part)));
  return texts.length && (must.length || used <= max) ? [{ ...hit, text: [head, texts.join(" | ")].filter(Boolean).join(": "), parts, told }] : [];
}

async function piecesOfFile(file: NoteFile, inPrompt: ReadonlySet<string>, timeline: PickEntry[]): Promise<Piece[][]> {
  const rows: Piece[][] = [];
  let heading: string[] = [];
  let section = 0;
  let moved: string | undefined;
  // a hidden label alone on its line ("Password:") hides what stands right under it
  let under = false;
  const read = (raw: string, at: number, choice?: Piece[]) => {
    const line = raw.trim();
    if (line.startsWith("#")) {
      heading = words(clean(line));
      section++;
      if (file.source === DREAMED_FILE) moved = /^## (\d{4}-\d{2}-\d{2}) /.exec(line)?.[1];
      // a rule can be a heading of MEMORY.md, and past the budget it does not load
      if (file.source !== "MEMORY.md" || hiddenFromRecall(line.replace(/^#+/, ""))) return;
      const text = clean(line);
      const key = `${file.source}\0${text.slice(0, 80)}`;
      const date = rowDate(text, file.mtime);
      rows.push([{ section, key, ref: `${file.source}:${at + (file.firstLine ?? 1)}`, source: file.source, tier: file.tier, date, order: date, topic: key, title: heading, label: [], asks: [], loaded: inPrompt.has(line), line, text, tokens: heading }]);
      return;
    }
    // a hidden done-log line still decides its ask's state, so Wink's own head of it stays: state, time and ask, never the ref or the quote
    const hidden = under || hiddenFromRecall(line);
    under = line !== "" && hidden && (under || /:\W*$/.test(line));
    const text = clean(hidden ? (isDoneLog(file.source) && doneHead(line)) || "" : line);
    if (!text) return;
    const table = line.startsWith("|");
    const cell = words(firstCell(text).slice(0, TITLE_CHARS));
    // a timeline field like "Picked:", a goal or an archived note belongs to its own entry, never one topic across entries
    const label = file.source === DREAMED_FILE ? [] : table ? cell : file.source === PICKS_SOURCE || /^(?:[-*]\s+)?Goal:\s/i.test(text) ? [] : words(/^(?:[-*]\s+)?([^:]{2,60}):\s/.exec(text)?.[1] ?? "").filter((word, _at, all) => all.length > 1 || !RULE_LABEL.test(word));
    const key = `${file.source}\0${text.slice(0, 80)}`;
    // a label is one topic only within its file and section; the done log's months are one file
    const scope = `${isDoneLog(file.source) ? "memory/done" : file.source}\0${heading.join(" ")}`;
    // the owner's quoted words can name any day, so a done-log row is dated by its stamp alone, and the later line wins within a minute
    const stamp = isDoneLog(file.source) ? ENTRY_STAMP.exec(text) : null;
    const date = moved ?? stamp?.[1] ?? rowDate(text, file.mtime);
    const shared = {
      section,
      key,
      ref: `${file.source}:${at + (file.firstLine ?? 1)}`,
      source: file.source,
      tier: file.tier,
      date,
      order: stamp ? `${stamp[1]} ${stamp[2]} ${String(at).padStart(7, "0")}` : date,
      topic: label.length ? `${scope}\0${label.join(" ")}` : key,
      title: table ? cell : [...cell, ...heading],
      label,
      asks: asksOf(label),
      loaded: inPrompt.has(line),
      line,
    };
    // an answer that is a secret together with its title is withheld here too
    const of = choice && { row: choice[0]?.choice!.name || !/^- Picked:/.test(line) ? choice[0] : undefined, field: bare(text) };
    rows.push(piecesOf(text).map((part) => ({ ...shared, text: part, tokens: words(part), ...(of && { of: { ...of, part: bare(part) } }) })));
  };
  const choices: Array<Piece[] | undefined> = [];
  if (file.source === PICKS_SOURCE) {
    for (const entry of parseTimeline(file.text).entries) {
      if (!entry.replacedBy && entry.picked) timeline.push(entry);
      if (choices.push(choiceRow(entry, file.tier)) % YIELD_EVERY === 0) await yieldLoop();
    }
  }
  rows.push(...choices.flatMap((row) => (row?.length ? [row] : [])));
  let begun = 0;
  // the timeline's own split, so the count of headings stays that of its entries
  for (const [at, raw] of file.text.split(choices.length ? /\r\n?|\n/ : /\r?\n/).entries()) {
    if (choices.length && startsEntry(raw)) begun++;
    read(raw, at, choices[begun - 1]);
    if ((at + 1) % PARSE_YIELD_EVERY === 0) await yieldLoop();
  }
  return rows;
}

// three reused rows: a term is at most MAX_WORD long and a word it can reach at most 2 longer
const rowA = new Int32Array(MAX_WORD + 8);
const rowB = new Int32Array(MAX_WORD + 8);
const rowC = new Int32Array(MAX_WORD + 8);
function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  if (b.length >= rowA.length) return limit + 1;
  let [before, previous, current] = [rowA, rowB, rowC];
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, before[j - 2]! + 1);
      current[j] = cost;
      if (cost < best) best = cost;
    }
    if (best > limit) return limit + 1;
    [before, previous, current] = [previous, current, before];
  }
  return previous[b.length]!;
}

// one bit per letter (folded into 32): each edit brings at most one letter the other word lacks
const letters = (word: string) => {
  let mask = 0;
  for (let i = 0; i < word.length; i++) mask |= 1 << (word.charCodeAt(i) % 32);
  return mask;
};
const bits = (mask: number) => {
  let count = 0;
  for (let rest = mask; rest; rest &= rest - 1) count++;
  return count;
};

const matchesToken = (token: string, option: string) =>
  token === option || (!skipped(token) && token.startsWith(option.slice(0, Math.max(4, option.length - 2))));

function hasNearPair(positions: number[][]): boolean {
  return positions.some((first, a) => positions.slice(a + 1).some((second) =>
    first.some((x) => second.some((y) => Math.abs(x - y) <= NEAR_WORDS))));
}

/** The rows a newer one of their topic outdates; a standing rule only by the same rule, a row under another heading called alike by one that states the same fact, an instruction by any that shares a word with it. */
async function outdatedRows(parsed: Piece[][]): Promise<Set<Piece[]>> {
  const topics = new Map<string, Piece[][]>();
  for (const row of parsed) {
    const topic = row[0]?.topic;
    if (topic === undefined) continue;
    const rows = topics.get(topic);
    if (rows) rows.push(row);
    else topics.set(topic, [row]);
  }
  const outdated = new Set<Piece[]>();
  let looked = 0;
  for (const [topic, rows] of topics) {
    const orderOf = (row: Piece[]) => row[0]!.order;
    const latest = rows.reduce((max, row) => (orderOf(row) > max ? orderOf(row) : max), "");
    const older = rows.filter((row) => orderOf(row) < latest);
    if (!older.length) continue;
    const newest = new Map<number, string>();
    for (const row of rows) if (orderOf(row) > (newest.get(row[0]!.section) ?? "")) newest.set(row[0]!.section, orderOf(row));
    // the done log's months are one file: a later line of an ask always outdates the earlier one
    const ruled = (row: Piece[]) => row.some(({ text }) => STANDING.test(text));
    const heads = (row: Piece[]) => orderOf(row) === newest.get(row[0]!.section);
    const stands = (row: Piece[]) => !isDoneLog(row[0]!.source) && (heads(row) || ruled(row) || row.some(({ text }) => INSTRUCTS.test(text)));
    const standing = older.filter(stands);
    for (const row of older) outdated.add(row);
    if (!standing.length) continue;
    const label = new Set(topic.split("\0").at(-1)!.split(" "));
    const facts = new Map(rows.map((row) => [row, new Set(row.flatMap(({ text }) => noteKey(text).split(" ")).filter((word) => !skipped(word) && !RULE_WORD.test(word) && !label.has(word)))] as const));
    const holders = new Map<string, Piece[][]>();
    for (const [row, fact] of facts) for (const word of fact) holders.set(word, [...holders.get(word) ?? [], row]);
    for (const row of standing) {
      const rule = ruled(row);
      const loose = !rule && !heads(row);
      const fact = loose ? new Set([...facts.get(row)!].filter((word) => !ORDER_WORD.test(word))) : facts.get(row)!;
      // more than three in four words are shared, so one of any quarter of them is
      const rare = [...fact].sort((a, b) => holders.get(a)!.length - holders.get(b)!.length).slice(0, loose ? fact.size : Math.ceil(fact.size / 4));
      // "Use npm" is a value a newer one replaces
      let same = loose && fact.size < 3;
      for (const other of new Set(rare.flatMap((word) => holders.get(word)!))) {
        if (++looked % YIELD_EVERY === 0) await yieldLoop();
        const theirs = facts.get(other)!;
        if (orderOf(other) <= orderOf(row)) continue;
        const shared = [...fact].filter((word) => theirs.has(word)).length;
        const most = Math.max(fact.size, theirs.size);
        same = loose || (rule ? shared === most : shared > most * 0.75);
        if (same) break;
      }
      if (!same) outdated.delete(row);
    }
  }
  return outdated;
}

function wordRepair(documents: ReadonlyMap<string, number>) {
  const vocabulary = [...documents.keys()].filter((word) => word.length >= 3);
  // a word within the repair limit shares its first or second letter (the repair rule) and is at most the limit longer or shorter
  const near = new Map<string, number[]>();
  const masks = Int32Array.from(vocabulary, letters);
  for (const [at, word] of vocabulary.entries()) {
    if (skipped(word)) continue;
    for (const key of [`0${word[0]}${word.length}`, `1${word[1]}${word.length}`]) {
      const bucket = near.get(key);
      if (bucket) bucket.push(at);
      else near.set(key, [at]);
    }
  }
  return (term: string, expired?: () => boolean): string[] => {
    if (term.length < 4 || documents.has(term)) return [term];
    const limit = term.length <= 5 ? 1 : 2;
    const ats = new Set<number>();
    for (let length = term.length - limit; length <= term.length + limit; length++) {
      for (const key of [`0${term[0]}${length}`, `1${term[1]}${length}`]) for (const at of near.get(key) ?? []) ats.add(at);
    }
    const found: Array<{ word: string; distance: number; count: number }> = [];
    const mask = letters(term);
    for (const [checked, at] of [...ats].sort((a, b) => a - b).entries()) {
      if (checked % DEADLINE_EVERY === 0 && expired?.()) break;
      if (bits(mask & ~masks[at]!) > limit || bits(masks[at]! & ~mask) > limit) continue;
      const word = vocabulary[at]!;
      const distance = editDistance(term, word, limit);
      if (distance <= limit) found.push({ word, distance, count: documents.get(word)! });
    }
    found.sort((a, b) => a.distance - b.distance || b.count - a.count);
    return [term, ...found.slice(0, 3).map((candidate) => candidate.word)];
  };
}

/** by: the later answers that took its place. was: what found the answers this one took the place of. */
type ChoiceHints = Map<string, { topic: string; keys: readonly string[]; by?: readonly string[]; was?: readonly string[] }>;

function choiceHints(nights: RestNight[], entries: readonly PickEntry[]) {
  const hints: ChoiceHints = new Map();
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const place = placer(entries);
  const rows = [...standing(nights).values()].filter(({ kind, back, about, reach }) => kind === "pick" && about && (!back || reach));
  const now = new Map(rows.map(({ id, text }) => [id, place(id, ({ key, picked }) => text.startsWith(`${key}: ${picked}`.replace(/[\r\n]+/g, " ")))]));
  for (const { id, about, keys = [] } of rows) hints.set(now.get(id)!, { topic: about!, keys });
  const ended = new Set<string>();
  const tie = (old: string, later: string) => {
    const own = hints.get(old);
    hints.set(old, { topic: "", keys: [], ...own, by: [...own?.by ?? [], later] });
    ended.add(later);
  };
  const latest = (id: string) => {
    for (let hops = 0; byId.get(id)?.replacedBy && hops < entries.length; hops++) id = byId.get(id)!.replacedBy!;
    return id;
  };
  for (const { id, old, mark } of endings(rows)) {
    tie(place(old, (entry) => cardMark(entry) === mark), latest(now.get(id)!));
    ended.add(now.get(id)!);
  }
  for (const entry of entries) {
    const own = hints.get(entry.id);
    if (!entry.replacedBy || !(own || ended.has(entry.id))) continue;
    const next = latest(entry.id);
    const later = hints.get(next) ?? { topic: "", keys: [] };
    hints.set(next, { ...later, was: [...later.was ?? [], entry.key, entry.picked, ...(own ? [own.topic, ...own.keys] : [])] });
    tie(entry.id, next);
  }
  return hints;
}

async function replacements(timeline: PickEntry[], hints: ChoiceHints, choices: Piece[]) {
  const ids = new Map(choices.map((row) => [row.choice!.entry.id, row]));
  const groups = new Map(timeline.map((entry) => [entry.id, new Set([entry.id])]));
  const subjects = new Map<string, { asks: string[]; numbers: string[]; topic?: string }>();
  const previous = new Map<string, Map<string, string>>();
  const exact = new Map<string, Set<string>>();
  const longer = new Map<string, Set<string>>();
  const join = (a: string, b: string, explicit = false) => {
    let left = groups.get(a)!;
    let right = groups.get(b) ?? new Set([b]);
    if (left === right) return;
    if (!explicit) {
      const first = subjects.get(a)!;
      const second = subjects.get(b)!;
      if (first.asks.length && second.asks.length && !first.asks.some((word) => second.asks.includes(word))) return;
      if ((!first.topic || first.topic !== second.topic) && first.numbers.length && second.numbers.length && first.numbers.join() !== second.numbers.join()) return;
    }
    if (left.size < right.size) [left, right] = [right, left];
    for (const id of right) {
      left.add(id);
      groups.set(id, left);
    }
  };
  for (const [at, entry] of timeline.entries()) {
    const { id, key, asked } = entry;
    const { by = [], topic, keys = [] } = hints.get(id) ?? {};
    for (const later of by) join(id, later, true);
    const label = words(key);
    const asks = asksOf(label);
    subjects.set(id, { asks, numbers: label.filter((word) => /^\d+$/.test(word)), topic });
    for (const text of new Set([topic, key, asked, ...keys])) {
      if (!text) continue;
      const terms = [...choiceTerms(choicePart(text))].filter((term) => term.length > 1 || /\d/.test(term));
      if (terms.length < 2 && (!terms.length || text !== topic)) continue;
      const name = [...terms].sort().join(" ");
      if (text === topic) {
        if (!previous.has(name)) previous.set(name, new Map());
        const questions = previous.get(name)!;
        const prior = questions.get(asks.join()) ?? (questions.size === 1 ? questions.values().next().value : undefined);
        if (prior) join(prior, id);
        questions.set(asks.join(), id);
      }
      if (!exact.has(name)) exact.set(name, new Set());
      exact.get(name)!.add(id);
      if (terms.length < 3 || terms.length > 6 || text === key || text === asked) continue;
      for (const term of [terms[0]!, terms.at(-1)!]) {
        if (/\d/.test(term)) continue;
        const short = terms.filter((word) => word !== term).sort().join(" ");
        if (!longer.has(short)) longer.set(short, new Set());
        longer.get(short)!.add(id);
      }
    }
    if ((at + 1) % YIELD_EVERY === 0) await yieldLoop();
  }
  for (const [name, same] of exact) {
    // A common phrase alone does not make every choice that uses it a revision.
    if (same.size > 4) continue;
    const qualified = longer.get(name);
    for (const id of same) {
      for (const other of same) join(id, other);
      if (qualified?.size === 1) for (const other of qualified) join(id, other);
    }
  }
  const topics = new Map<Piece, Piece[]>();
  const ages = new Map([...timeline].sort((a, b) => touchedAt(a) - touchedAt(b)).map(({ id }, age) => [id, age]));
  for (const group of new Set(groups.values())) {
    const members = [...group].flatMap((id) => ids.get(id) ?? []);
    // A missing or withheld successor cannot leave its predecessor looking current.
    const held = Math.max(-1, ...[...group].filter((id) => !ids.has(id)).map((id) => ages.get(id) ?? Infinity));
    const sorted = members.filter((row) => ages.get(row.choice!.entry.id)! > held).sort((a, b) => ages.get(b.choice!.entry.id)! - ages.get(a.choice!.entry.id)!);
    for (const row of members) topics.set(row, sorted);
  }
  return topics;
}

async function choiceSearch(choices: Piece[], hints: ChoiceHints, picks: ReadonlySet<string>, timeline: PickEntry[]) {
  const postings = new Map<string, Map<Piece, number>>();
  const mark = new Map(choices.map((row) => [row, toldMark(row.choice!.entry)]));
  const topics = await replacements(timeline, hints, choices);
  const titles = new Map<Piece, Set<string>>();
  const short = new Map<Piece, string>();
  const cards = new Map<Piece, string>();
  const forms = new Map<string, number>();
  for (const [at, row] of choices.entries()) {
    const { entry, name } = row.choice!;
    const hint = hints.get(entry.id);
    const subject = choicePart(hint?.topic || name);
    const phrases = [...hint?.keys ?? [], ...hint?.was ?? []].map(choicePart);
    const question = choicePart(entry.asked ?? "");
    const title = choiceTerms(name);
    const subjects = choiceTerms(subject);
    const keywords = choiceTerms(phrases.join(" "));
    if (subjects.size && /[?？]$/.test(name) && Buffer.byteLength(subject) < Buffer.byteLength(name)) short.set(row, subject);
    titles.set(row, title);
    if ([...choiceTerms(question)].some((word) => !title.has(word))) cards.set(row, question);
    row.asks = asksOf(words([name, question, ...phrases].join(" ")));
    const all = [row.text, subject, ...phrases].join(" ");
    for (const word of new Set(words(all))) if (/^[a-z]{3,32}$/.test(word)) forms.set(word, (forms.get(word) ?? 0) + 1);
    for (const word of choiceTerms(all)) {
      if (!postings.has(word)) postings.set(word, new Map());
      postings.get(word)!.set(row, title.has(word) ? 2 : subjects.has(word) ? 1.8 : keywords.has(word) ? 1.35 : 1);
    }
    if ((at + 1) % YIELD_EVERY === 0) await yieldLoop();
  }
  const repair = wordRepair(forms);
  return (query: string, context: RecallContext = {}, told: string | undefined, marks: ReadonlySet<string>, rows: ReadonlySet<string>) => {
    const main = choiceTerms(query);
    const file = basename(context.file?.replaceAll("\\", "/") ?? "").replace(/\.[^.]+$/, "");
    const extra = choiceTerms([...(context.recent ?? []).slice(-2).map((text) => userTyping(text)), searchable(file)].join(" "));
    const asks = asksOf(words(query));
    const numbered = /\b\d+\b/.test(query);
    const followUp = CHOICE_ASK.test(query) && main.size <= 1;
    const originals = new Map(words(query).map((word) => [choiceWord(word), word]));
    const scores = new Map<Piece, { score: number; hits: number; direct: boolean; distinct: boolean }>();
    for (const word of [...new Set([...main, ...extra])].slice(0, 64)) {
      const direct = main.has(word);
      if (!direct && numbered && /^\d+$/.test(word)) continue;
      const near = !postings.has(word) && direct && /^[a-z]+$/.test(word)
        ? repair(originals.get(word) ?? word).slice(1).map(choiceWord).find((term) => postings.has(term)) : undefined;
      const matches = postings.get(near ?? word);
      if (!matches) continue;
      const rarity = Math.log(1 + choices.length / matches.size);
      const weight = rarity * (near ? 0.65 : direct ? 1 : 0.25);
      for (const [row, boost] of matches) {
        const found = scores.get(row) ?? { score: 0, hits: 0, direct: false, distinct: false };
        found.score += boost * weight;
        found.hits++;
        found.direct ||= direct;
        const named = titles.get(row)!;
        const question = asks.length && row.asks.length;
        const same = row.asks.some((ask) => asks.includes(ask));
        found.distinct ||= direct && !numbered && (question ? same && (!near || named.has(near)) :
          !near && (main.size === 1 && matches.size <= 6 || rarity >= CHOICE_RARITY && word.length >= 2));
        if (direct && !near && named.has(word) && (!question || same) && [...named].every((term) => main.has(term))) {
          found.distinct = true;
          found.score += 10;
        }
        scores.set(row, found);
      }
    }
    const ranked = [...scores].filter(([, { hits, direct, distinct }]) => distinct || hits >= 2 && (direct || followUp)).sort((a, b) => b[1].score - a[1].score);
    const shown = told === undefined ? picks : shownPicks(told);
    const found: RecallHit[] = [];
    const questions: { hit: RecallHit; full: string; question?: string }[] = [];
    const asked: typeof questions = [];
    const fronts: RecallHit[] = [];
    const visited = new Set<Piece>();
    let bytes = Buffer.byteLength(RECALL_HEADER);
    matches: for (const [match, { score }] of ranked) {
      if (visited.has(match)) continue;
      const topic = topics.get(match)!;
      for (const row of topic) {
        if (found.length === CHOICE_PLACES) break matches;
        if (marks.has(mark.get(row)!) || rows.has(row.key)) {
          continue;
        }
        const { entry, current } = row.choice!;
        const held = heldParts(entry, shown, marks, picks);
        // beside an earlier answer the newest is said again, as the front may be far away
        const again = held.newest && row === topic[0] && topic.some((each) => each !== row && !heldParts(each.choice!.entry, shown, marks, picks).newest);
        let card = entry;
        if (context.shared) {
          const visible = pickShown(entry, context.shared);
          // one that stands cut names no field, and what its cut hides is not for the group
          if (!visible?.fields.length) break;
          card = { ...entry, key: choicePart(visible.fields[0]!), tweaks: tweaksShown(entry).filter(({ said }) => visible.fields.includes(said)) };
        }
        const parts = choiceParts(card).filter((part) => part === current && (!held.newest || again) || !held.parts.has(part) && !rows.has(partRow(row.topic, part)));
        const question = context.shared ? undefined : cards.get(row);
        const unsaid = question && !held.parts.has(question) && !rows.has(partRow(row.topic, question)) ? question : undefined;
        const whole = { ...card, key: `${card.key} (the card asked: ${unsaid})` };
        const older = row === topic[0] ? "" : "earlier answer, a later one may have changed it";
        if (!parts.length) {
          const said = choiceTerms([row.choice!.name, ...held.parts, pickShown(entry, shown)?.cut ?? ""].join(" "));
          if (!unsaid || ![...choiceTerms(unsaid)].some((word) => main.has(word) && !said.has(word))) continue;
          const both = [...new Set([current, entry.picked])];
          fronts.push({ ...row, text: (older && `[${older}] `) + choiceText(whole, both), parts: [...both, unsaid], score, told: true });
          continue;
        }
        const label = older || (held.newest && !again ? "newer answer in front" : topic.length > 1 ? "newer answer" : "");
        const prefix = label ? `[${label}] ` : "";
        const subject = !context.shared && short.get(row);
        const text = prefix + choiceText(subject ? { ...card, key: subject } : card, parts);
        const size = Buffer.byteLength(`\n- ${CHOICE_SOURCE}, ${row.date}: ${text}`);
        if (bytes + size > 4096) break;
        bytes += size;
        const hit = { ...row, text, parts, score, told: true };
        found.push(hit);
        if (subject) questions.push({ hit, full: prefix + choiceText(card, parts) });
        if (unsaid) asked.push({ hit, full: prefix + choiceText(whole, parts), question: unsaid });
      }
      for (const row of topic) visited.add(row);
    }
    for (const { hit, full, question } of [...questions, ...asked]) {
      const extra = Buffer.byteLength(full) - Buffer.byteLength(hit.text);
      if (bytes + extra > 4096) continue;
      hit.text = full;
      if (question) hit.parts!.push(question);
      bytes += extra;
    }
    for (const hit of fronts) {
      const size = Buffer.byteLength(`\n- ${CHOICE_SOURCE}, ${hit.date}: ${hit.text}`);
      if (found.length === CHOICE_PLACES || bytes + size > 4096) continue;
      found.push(hit);
      bytes += size;
    }
    if (bytes + found.length * (PICKS_SOURCE.length - CHOICE_SOURCE.length) > 4096) {
      for (const hit of found) hit.source = CHOICE_SOURCE;
    }
    return found;
  };
}

/** inPrompt: the trimmed lines every turn already carries, picks: those of its choices. A note among them is not searched, but an older row of the same topic still counts as outdated. */
export async function buildRecallIndex(files: NoteFile[], inPrompt: ReadonlySet<string> = new Set(), picks: ReadonlySet<string> = new Set(), hints: ChoiceHints = new Map()): Promise<RecallIndex> {
  const parsed: Piece[][] = [];
  const timeline: PickEntry[] = [];
  let paused = 0;
  for (const file of files) {
    for (const row of await piecesOfFile(file, inPrompt, timeline)) parsed.push(row);
    // many small files in a row hold the app as long as a big one
    if (parsed.length - paused < PARSE_YIELD_EVERY) continue;
    paused = parsed.length;
    await yieldLoop();
  }
  const outdated = await outdatedRows(parsed);
  const rested = new Set(hints.size ? parsed.flatMap(([row]) => row?.choice && canRecallChoice(row.choice.entry) ? [row] : []) : []);
  const rows = parsed.filter((row) => !outdated.has(row) && row.every((piece) => !piece.loaded && !rested.has(piece.of?.row ?? piece)));
  const lines = rows.some(([piece]) => piece!.of) ? await indexRows(rows.filter(([piece]) => !piece!.choice), inPrompt, picks) : undefined;
  const index = await indexRows(rows.filter(([piece]) => !piece!.of), inPrompt, picks, lines);
  if (rested.size) index.choices = await choiceSearch([...rested], hints, picks, timeline);
  return index;
}

async function indexRows(rows: Piece[][], inPrompt: ReadonlySet<string>, picks: ReadonlySet<string>, lines?: RecallIndex): Promise<RecallIndex> {
  const pieces = rows.flat();
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE VIRTUAL TABLE notes USING fts5(text, asks, tokenize='porter unicode61')");
  const insert = db.prepare("INSERT INTO notes(rowid, text, asks) VALUES (?, ?, ?)");
  db.exec("BEGIN");
  for (const [index, piece] of pieces.entries()) {
    insert.run(index + 1, piece.text, piece.asks.join(" "));
    if ((index + 1) % YIELD_EVERY === 0) await yieldLoop();
  }
  db.exec("COMMIT");
  const search = db.prepare(`SELECT rowid AS id, bm25(notes) AS score FROM notes WHERE notes MATCH ? ORDER BY bm25(notes), rowid LIMIT ${HIT_LIMIT}`);

  // how many rows hold each note token, and which pieces do in their text and in their title
  const documents = new Map<string, number>();
  const postings = new Map<string, number[]>();
  const titled = new Map<string, number[]>();
  const asking = new Map<string, number>();
  let at = 0;
  for (const row of rows) {
    const first = at;
    for (const ask of row[0]?.asks ?? []) asking.set(ask, (asking.get(ask) ?? 0) + 1);
    for (const piece of row) {
      for (const token of piece.tokens) {
        const list = postings.get(token);
        const last = list ? list[list.length - 1]! : -1;
        if (last < first) documents.set(token, (documents.get(token) ?? 0) + 1);
        if (!list) postings.set(token, [at]);
        else if (last !== at) list.push(at);
      }
      for (const token of piece.title) {
        const list = titled.get(token);
        if (!list) titled.set(token, [at]);
        else if (list[list.length - 1] !== at) list.push(at);
      }
      if (++at % YIELD_EVERY === 0) await yieldLoop();
    }
  }
  // the notes' Korean words by the noun their particle hangs on
  const byNoun = new Map<string, string[]>();
  for (const word of documents.keys()) {
    const noun = withoutParticle(word);
    if (noun === word) continue;
    const list = byNoun.get(noun);
    if (list) list.push(word);
    else byNoun.set(noun, [word]);
  }
  const korean = /^[가-힣]{2,}$/;
  const names = lines ? [...new Set(pieces.flatMap(({ choice }) => choice ? words(choice.name) : []))].filter((word) => korean.test(word)).sort((a, b) => b.length - a.length) : [];
  const knownEnding = (rest: string) => documents.has(withoutParticle(rest)) || /^(?:엔|용|용으로)$/.test(rest);
  // the noun with every particle the notes give it; a word that takes particles itself (고양이는) is a noun, never a shorter one's form
  const kin = (term: string): string[] => {
    const noun = byNoun.has(term) ? term : withoutParticle(term);
    const forms = [noun, ...(byNoun.get(noun) ?? []).filter((word) => !byNoun.has(word))].filter((word) => word !== term && documents.has(word));
    if (!names.length || forms.length || documents.has(term) || !korean.test(noun)) return forms;
    for (const word of names) if (term.startsWith(word) && knownEnding(term.slice(word.length))) return [word];
    return [];
  };
  const total = rows.length;
  const maxIdf = Math.log(1 + (total + 0.5) / 0.5);
  const idfOf = (count: number) => Math.log(1 + (total - count + 0.5) / (count + 0.5));
  const idf = (word: string) => {
    const count = documents.get(word) ?? 0;
    return count ? idfOf(count) : maxIdf;
  };
  const repair = wordRepair(documents);
  const rareBar = Math.min(RARE_IDF, idfOf(1));
  if (at >= YIELD_EVERY) await yieldLoop();
  const universe = [...new Set([...postings.keys(), ...titled.keys()])].sort();
  if (at >= YIELD_EVERY) await yieldLoop();
  // every note token that matchesToken would match to each group, as one bit per group
  const groupBits = (groups: string[][]) => {
    const found = new Map<string, number>();
    for (const [group, options] of groups.entries()) {
      for (const option of options) {
        const prefix = option.slice(0, Math.max(4, option.length - 2));
        let low = 0;
        let high = universe.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (universe[middle]! < prefix) low = middle + 1;
          else high = middle;
        }
        for (let at = low; at < universe.length && universe[at]!.startsWith(prefix); at++) {
          const token = universe[at]!;
          if (matchesToken(token, option)) found.set(token, (found.get(token) ?? 0) | (1 << group));
        }
      }
    }
    return found;
  };
  const matched = new WeakMap<Terms, Map<string, number>>();
  const known = (groups: string[][]) => groups.map((group) => group.filter((option) => documents.has(option)));
  const weight = (options: string[]) => (options.length ? Math.max(...options.map(idf)) : maxIdf);
  const titleOf = (hit: Piece) => new Set(hit.label.filter((word) => !skipped(word)));
  /** The rarity of a question word the title shares with the message, once the title holds all else the message names or has one other word itself; else 0. */
  const askWeight = ({ asks, groups }: Terms, found: ReadonlyMap<string, number>, hit: Piece) => {
    const same = hit.asks.filter((ask) => asks.includes(ask));
    const named = same.length && hit.label.reduce((mask, word) => mask | (found.get(word) ?? 0), 0);
    return named && (titleOf(hit).size === 1 || bits(named) === groups.length) ? Math.max(...same.map((ask) => idfOf(asking.get(ask)!))) : 0;
  };
  // Unknown words count against coverage unless the question names the choice by distinct title words.
  const coverage = (terms: Terms, groups: string[][], held?: (row: Piece) => boolean) => {
    const whole = groups.reduce((sum, group) => sum + weight(group), 0);
    const present = groups.reduce((sum, group) => sum + (group.length ? weight(group) : 0), 0);
    return (cover: number, hit: Piece, asked: number) => {
      if (cover / whole >= MIN_COVER) return true;
      if (asked && hit.choice && titleOf(hit).size === 1 && !held?.(hit)) return true;
      if (!terms.choice || !hit.choice || cover / present < MIN_COVER || held?.(hit)) return false;
      const title = titleOf(hit);
      const found = new Set(groups.map((group) => group.find((word) => title.has(word))).filter((word) => word !== undefined));
      return found.size + Number(asked > 0) >= 2 && (found.size === title.size || [...found].some((word) => /[가-힣]/.test(word)));
    };
  };

  const index: RecallIndex = {
    terms(query, expired, extra = "") {
      const all = words(redactSecretsInText(query));
      const known = words(redactSecretsInText(extra)).filter((word) => documents.has(word) || kin(word).length);
      const parts = new Set<string>();
      const joined: string[] = [];
      for (let i = 0; i + 1 < all.length; i++) {
        const pair = all[i]! + all[i + 1]!;
        if (documents.has(pair) && !documents.has(all[i + 1]! + all[i]!)) {
          joined.push(pair);
          parts.add(all[i]!).add(all[i + 1]!);
        }
      }
      const base = [...new Set([...all, ...known].filter((word) => !skipped(word) && !parts.has(word) && word.length <= MAX_WORD))];
      const list = [...base, ...joined].sort((a, b) => idf(b) - idf(a)).slice(0, MAX_TERMS);
      return { list, groups: list.map((term) => [...new Set([...repair(term, expired), ...kin(term)])]), asks: asksOf(all).filter((ask) => asking.has(ask)), choice: !!lines && CHOICE_ASK.test(query) };
    },
    possible(terms) {
      const { groups, asks } = terms;
      const inNotes = known(groups);
      const found = inNotes.filter((options) => options.length);
      if (!found.length || found.length + asks.length < 2 || !(asks.length || found.some((options) => weight(options) >= rareBar))) return false;
      const enough = coverage(terms, inNotes);
      // every gate rule but nearness, checked on each piece from the postings, so a turn no piece could pass skips the search
      const tokens = groupBits(inNotes);
      matched.set(terms, tokens);
      const weights = inNotes.map(weight);
      let scan = 0;
      for (const token of tokens.keys()) scan += postings.get(token)?.length ?? 0;
      if (scan > SCAN_POSTINGS) return true;
      const masks = new Map<number, number>();
      for (const [token, mask] of tokens) for (const at of postings.get(token) ?? []) masks.set(at, (masks.get(at) ?? 0) | mask);
      const inTitle = new Set([...tokens.keys()].flatMap((token) => titled.get(token) ?? []));
      return [...masks].some(([at, mask]) => {
        const asked = askWeight(terms, tokens, pieces[at]!);
        if (!inTitle.has(at) || bits(mask) + Number(asked > 0) < 2) return false;
        const groups = weights.flatMap((value, group) => (mask & (1 << group) ? [value] : []));
        return [asked, ...groups].some((value) => value >= rareBar) && enough(groups.reduce((sum, value) => sum + value, 0), pieces[at]!, asked);
      });
    },
    hits({ groups, asks }) {
      const terms = [...new Set(groups.flat())];
      const quoted = (term: string) => `"${term}"`;
      let match = [...terms.map(quoted), ...asks.map((ask) => `asks : "${ask}"`)].join(" OR ");
      if (!match) return [];
      // A word on most rows cannot pass alone. Let FTS skip scoring those rows.
      const common = terms.find((term) => (documents.get(term) ?? 0) > total / 2);
      if (common && terms.length > 1 && !asks.length) match = `(${match}) AND (${terms.filter((term) => term !== common).map(quoted).join(" OR ")})`;
      // SAFETY: the SELECT above names exactly these two columns.
      return (search.all(match) as Array<{ id: number; score: number }>).map((hit) => ({ ...pieces[hit.id - 1]!, score: hit.score }));
    },
    matches(terms, hits, held) {
      const inNotes = known(terms.groups);
      const enough = coverage(terms, inNotes, held);
      const weights = inNotes.map(weight);
      const found = matched.get(terms) ?? groupBits(inNotes);
      return hits.filter((hit) => {
        if (!hit.title.some((token) => found.has(token))) return false;
        const at = inNotes.map((): number[] => []);
        for (const [position, token] of hit.tokens.entries()) {
          const mask = found.get(token);
          if (mask) for (const group of at.keys()) if (mask & (1 << group)) at[group]!.push(position);
        }
        const positions = at.filter((list) => list.length);
        const cover = at.reduce((sum, list, group) => sum + (list.length ? weights[group]! : 0), 0);
        const asked = askWeight(terms, found, hit);
        const rare = asked >= rareBar || at.some((list, group) => list.length && weights[group]! >= rareBar);
        return positions.length + Number(asked > 0) >= 2 && rare && enough(cover, hit, asked) && (asked > 0 || hasNearPair(positions) || (hit.choice !== undefined && at.every((list) => list.length)));
      });
    },
    gate(terms, hits, told, marks = new Set(), rows = new Set()) {
      const loaded = told === undefined ? inPrompt : promptLines(told);
      const shown = told === undefined ? picks : shownPicks(told);
      const found = matched.get(terms) ?? groupBits(known(terms.groups));
      const sender = (row: Piece, score: number, asked: (word: string) => number) => {
        const held = heldParts(row.choice!.entry, shown, marks, picks);
        const newest = held.newest || rows.has(row.key);
        // after a change back the chat holds the words of the answer, not that it counts again
        const has = (field: string, part = field) => (newest || field !== row.choice!.current) && [field, part].some((each) => held.parts.has(each) || rows.has(partRow(row.topic, each)));
        return { has, within: (max: number, must?: readonly ChoiceLine[]) => sentChoice({ ...row, score }, row.choice!, newest, has, asked, max, must) };
      };
      const current = (row: Piece) => rows.has(row.key) || heldParts(row.choice!.entry, shown, marks, picks).newest;
      return index.matches(terms, hits, current).flatMap((hit) => {
        if (hit.line !== undefined && loaded.has(hit.line)) {
          const held = new Set(words(hit.line));
          if (hit.tokens.every((token) => !found.has(token) || held.has(token))) return [];
        }
        if (hit.of) {
          const { row, field, part } = hit.of;
          if (!row) return [];
          const { has, within } = sender(row, hit.score, () => 0);
          return has(field, part) ? [] : [{ ...hit, within }];
        }
        if (!hit.choice) return [hit];
        const { within } = sender(hit, hit.score, (word) => found.get(word) ?? 0);
        return within(MAX_CHARS).map((sent) => ({ ...sent, within }));
      });
    },
    get lines() {
      return lines ?? index;
    },
    close() {
      lines?.close();
      db.close();
    },
  };
  return index;
}

export interface MemoryLookupDeps {
  dataDir: string;
  notesPath: (botId: string) => string | undefined;
  notesEnabled?: (botId: string) => boolean;
  /** What the bot's prompts take, so lookup finds what they leave out. */
  share?: (botId: string) => MemoryShare | undefined;
  /** Every ask in the bot's task records; parked ones are hidden from its asks list, so lookup finds them. */
  asks?: (botId: string) => readonly TaskAsk[];
  now?: () => number;
  /** High-resolution ms, for the budget. */
  clock?: () => number;
}

/* oxlint-disable anti-slop/no-unknown-parameters -- provider resume cursors are opaque. */
export interface MemoryLookup {
  /** held: the next turns' recall waits for this build, so a note that just left the prompt, or synced before a restart, is found. */
  refresh(botId: string, held?: boolean): Promise<void>;
  /** The build a held refresh or a new day still owes, or nothing to wait for. */
  ready(botId: string): Promise<void> | undefined;
  /** The recall note for a turn, or nothing. No I/O and no build. told: the prompt a running session holds; marks: the choices it was told since, by the return notice of this turn too. */
  take(botId: string, threadId: string, cursor: unknown, text: string, told?: string, marks?: readonly string[], context?: RecallContext): string[];
  /** The provider took the last take's turn, so its rows now count as shown. Gives the marks of the choices the session now holds whole. */
  accepted(botId: string, threadId: string): string[];
  /** The last take never reached the provider, so its rows are still unseen. */
  release(botId: string, threadId: string): void;
  shortened(botId: string, threadId: string, sessionId: string, active?: boolean): void;
  settled(botId: string, threadId: string, cursor: unknown): Promise<void>;
}

export const cursorKey = (cursor: unknown) => (cursor === undefined || cursor === null ? "" : JSON.stringify(cursor));
/* oxlint-enable anti-slop/no-unknown-parameters */

/** Only the nights searched on this turn can leave anything out of its prompt. */
export function recallTurn(lookup: MemoryLookup, mode: false | "guest" | "choices" | "all", ...[botId, threadId, cursor, text, told, marks, context]: Parameters<MemoryLookup["take"]>) {
  let nights: RestNight[] = [];
  let initial: readonly string[] = [];
  const delivered: string[] = [];
  const shared = mode === "choices" ? shownPicks(picksPrompt(botId, { max: context?.maxPicks, nights: [] })) : undefined;
  const notes = mode && mode !== "guest" ? lookup.take(botId, threadId, cursor, text, told, marks, {
    ...(!shared && context), shared, indexed: (indexed, sent) => { nights = indexed; initial = sent; },
  }) : [];
  const steer = (message: string) => {
    const sent: string[] = [];
    const held = [...(marks ?? []), ...initial, ...delivered];
    const notes = nights.length ? lookup.take(botId, threadId, cursor, message, told, held, { shared, steer: sent }) : [];
    return { notes, accepted: () => { delivered.push(...sent.splice(0)); } };
  };
  const folded = new Map<number, string[]>();
  return {
    notes,
    delivered: nights.length ? delivered : undefined,
    steer,
    shortened() {
      marks = [];
      initial = [];
    },
    memorySystemPrompt: (id: string, readOnly: boolean, enabled: boolean, owner: boolean, held?: string, share?: MemoryShare) =>
      memorySystemPrompt(id, readOnly, enabled, owner, held, share, nights, Boolean(shared)),
    fold(message: string, position: number) {
      if (!folded.has(position)) {
        const input = steer(message);
        input.accepted();
        folded.set(position, input.notes);
      }
      return folded.get(position)!;
    },
  };
}

type LookupLog = {
  at: number;
  botId: string;
  words: string[];
  rows: Array<{ row: string; score: number }>;
  ms: number;
  cut?: number;
  fired: boolean;
  reason: "fired" | "no-index" | "no-words" | "no-match" | "shown" | "budget" | "error";
};

type Source = { source: string; tier: 0 | 1; path: string; mtime: number; size: number };

async function statSource(source: string, tier: 0 | 1, path: string): Promise<Source | null> {
  return stat(path).then((info) => (info.isFile() ? { source, tier, path, mtime: info.mtimeMs, size: info.size } : null), () => null);
}

// MEMORY.md once some of it no longer loads; of a lone line cut inside, what follows the cut
function longMemory(botId: string, loaded: LoadedMemory | null): { text: string; firstLine?: number } | null {
  if (!loaded?.truncated) return null;
  const raw = memoryFileRaw(botId);
  if (loaded.hidden || loaded.newest) return { text: raw };
  return raw.startsWith(loaded.text) ? { text: raw.slice(loaded.text.length), firstLine: loaded.text.split("\n").length } : null;
}

// a file past the corpus cap leaves out its first lines: most of those load
function newestLines({ text, firstLine = 1 }: { text: string; firstLine?: number }) {
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_CORPUS_BYTES) return { text, firstLine };
  const from = bytes.indexOf(0x0a, bytes.length - MAX_CORPUS_BYTES - 1) + 1;
  return { text: bytes.subarray(from).toString("utf8"), firstLine: firstLine + bytes.subarray(0, from).toString("utf8").split("\n").length - 1 };
}

/** A bot's asks across its owner's chats, each as its newest record has it; room and routine threads (`notOwner`) hold other people's words. */
export function botAsks(
  bot: { threadId: string; tasks?: readonly { threadId: string }[] } | null | undefined,
  read: (threadId: string) => { updatedAt?: number; asks?: readonly TaskAsk[] } | null,
  notOwner: ReadonlySet<string>,
): TaskAsk[] {
  if (!bot) return [];
  const threads = new Set([bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)].filter((threadId) => !notOwner.has(threadId)));
  // a chat whose record will not read sits out; the rest still reach memory and the repos they cite
  return latestTaskAsks([...threads].flatMap((threadId) => viewTaskState(threadId, read) ?? []), (ask) => ask.ask);
}

function parkedAsksFile(asks: readonly TaskAsk[], now: number): NoteFile | null {
  const parked = asks.filter((ask) => isOpenAsk(ask) && ask.until !== undefined && ask.until > now);
  if (!parked.length) return null;
  const text = parked.map((ask) => `- ${ask.ask} (${ask.id}, parked until ${localDay(ask.until!)})`).join("\n");
  return { source: ASKS_SOURCE, tier: 0, text, mtime: Math.max(...parked.map((ask) => ask.changedAt)) };
}

// the typed words drop a paragraph over the note-taker's limits; its start is still searched, by the words the notes have
function clippedParagraphs(text: string): string {
  const long = withoutBlocks(text).split(/\n\s*\n/)
    .filter((paragraph) => !paragraph.includes("<") && (paragraph.length > PARAGRAPH_CHARS || paragraph.split("\n").length > PARAGRAPH_LINES));
  return userTyping(long.map((paragraph) => paragraph.replace(/`/g, "").split("\n").slice(0, PARAGRAPH_LINES).join("\n").slice(0, PARAGRAPH_CHARS).replace(/\s+\S*$/, "")).join("\n\n"), false);
}

// only a secret's value is held back, never the whole message: a key-shaped word, a secret's label, and what follows a label
export function searchable(text: string): string {
  const chunks = text.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  let after: "label" | "value" | null = null;
  for (const [at, chunk] of chunks.entries()) {
    // a two-word label ("api key"), never a withheld value plus the next word
    if (secretLike(chunk) || (after === null && at > 0 && secretLike(`${chunks[at - 1]} ${chunk}`))) {
      // a key-shaped word is the value itself; a plain word is a label whose value follows
      after = /\d/.test(chunk) || chunk.length > 24 ? "value" : "label";
      continue;
    }
    // the word after a label, then any number-bearing words that continue it ("4111 1111 1111 1111")
    if (after === "label" || (after === "value" && /\d/.test(chunk))) {
      after = "value";
      continue;
    }
    after = null;
    kept.push(chunk);
  }
  return kept.join(" ");
}

// Set-aside copies have their own notice. Undo backups stay out of recall, and so does the rest list: the lines it names are found where they lie.
function sideFiles(root: string): string[] {
  return (memoryTopicNames(root) ?? [])
    .filter((name) => !PARKED_COPY.test(name) && !isRestingFile(name) && !name.split("/").some((part) => BACKUP.test(part)))
    .map((name) => `memory/${name}`).sort();
}

// the saved lines past the cut, oldest first, as many as the room left in the corpus holds
function withinBudget(text: string, room: number): string {
  if (Buffer.byteLength(text) <= room) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    used += Buffer.byteLength(line) + 1;
    if (used > room) break;
    kept.push(line);
  }
  return kept.join("\n");
}

// the corpus cap skips what no longer fits, so the done log's oldest months leave recall first; their files stay
const doneMonthsNewestFirst = (files: string[]) => [...files.filter((file) => !isDoneLog(file)), ...files.filter(isDoneLog).reverse()];

async function readNoteFiles(botId: string, sources: Source[], loaded: LoadedMemory | null, factsBytes?: number): Promise<NoteFile[]> {
  const files: NoteFile[] = [];
  let bytes = 0;
  for (const { source, tier, path, mtime, size } of sources) {
    // an import file only counts for the lines past the cut: a big one fills what is left, it is not skipped whole
    const shared = source === ABOUT_YOU_SOURCE || source === IMPORT_SOURCE;
    // what left the front is found in the archive and the decisions alone, so both are read whole and take no room from the other files
    const main = tier === 0 && source === "MEMORY.md";
    if (!shared && source !== DREAMED_FILE && source !== PICKS_SOURCE) {
      const counted = main ? Math.min(size, MAX_CORPUS_BYTES) : size;
      if (bytes + counted > MAX_CORPUS_BYTES) continue;
      bytes += counted;
    }
    if (main) {
      const long = longMemory(botId, loaded);
      if (long) files.push({ source, tier, mtime, ...newestLines(long) });
      continue;
    }
    if (shared) {
      // the lines before the cut already ride in every prompt
      const text = withinBudget(source === IMPORT_SOURCE ? botImportPastTheCut(botId, factsBytes) : aboutYouPastTheCut(factsBytes), MAX_CORPUS_BYTES - bytes);
      bytes += Buffer.byteLength(text);
      if (text) files.push({ source, tier, mtime, text });
      continue;
    }
    const text = await readFile(path, "utf8").catch(() => null);
    // a replaced pick is history, never a recall hit
    if (text !== null) files.push({ source, tier, text: source === PICKS_SOURCE ? currentOnly(text) : text, mtime });
  }
  return files;
}

export function createMemoryLookup(deps: MemoryLookupDeps): MemoryLookup {
  const now = deps.now ?? Date.now;
  const clock = deps.clock ?? (() => performance.now());
  const logFile = join(deps.dataDir, LOG_FILE);
  // null: no list, so every bot
  let listed: Set<string> | null = null;
  const on = (botId: string) => !listed || listed.has(botId);
  const notesEnabled = deps.notesEnabled ?? (() => true);
  const indexes = new Map<string, { index: RecallIndex; nights: RestNight[]; signature: string; day: string; owner: boolean; maxBytes?: number }>();
  const runs = new Map<string, number>();
  const building = new Map<string, Promise<void>>();
  const owed = new Set<string>();
  // rows: what a session was sent; lines: the rows 1.0.355 would have sent it by now
  const shown = new Map<string, { cursor: string; rows: Set<string> }>();
  const counted = new Map<string, { cursor: string; rows: Set<string> }>();
  const pending = new Map<string, { session: string; rows: string[]; lines: string[]; told: string[] }>();
  const markKey = (botId: string, threadId: string) => `${botId}\0${threadId}`;

  const loadFlags = async () => {
    const parsed = await readFile(join(deps.dataDir, FLAG_FILE), "utf8")
      .then((text) => z.array(z.string()).safeParse(parseJson(text)), (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? undefined : null))
      .catch(() => null);
    // a list that cannot be read turns lookup off rather than on for bots it may leave out
    listed = parsed === undefined ? null : new Set(parsed?.success ? parsed.data : []);
  };

  const drop = (botId: string) => {
    indexes.get(botId)?.index.close();
    indexes.delete(botId);
  };

  const sourcesOf = async (botId: string, own: boolean, overflow: boolean, ownOverflow: boolean): Promise<Source[]> => {
    const root = workspaceDir(botId);
    const notes = deps.notesPath(botId);
    const found = await Promise.all(!own ? [
      ...(overflow ? [statSource(ABOUT_YOU_SOURCE, 0, aboutYouFile())] : []),
      ...(ownOverflow ? [statSource(IMPORT_SOURCE, 0, botImportFile(botId))] : []),
    ] : [
      statSource("MEMORY.md", 0, join(workspaceDir(botId), "MEMORY.md")),
      ...doneMonthsNewestFirst(sideFiles(root)).map((file) => statSource(file, 0, join(root, file))),
      ...(notes ? [statSource(basename(notes), 1, notes)] : []),
      ...(overflow ? [statSource(ABOUT_YOU_SOURCE, 0, aboutYouFile())] : []),
    ]);
    return found.filter((source) => source !== null);
  };

  const build = async (botId: string, run: number) => {
    try {
      await loadFlags();
      const share = deps.share?.(botId);
      const overflow = Boolean(aboutYouPastTheCut(share?.facts));
      const ownOverflow = Boolean(botImportPastTheCut(botId, share?.facts));
      if (!on(botId) && !overflow && !ownOverflow) {
        drop(botId);
        return;
      }
      const sources = await sourcesOf(botId, on(botId), overflow, ownOverflow);
      const asks = on(botId) ? parkedAsksFile(deps.asks?.(botId) ?? [], now()) : null;
      // the day: which notes load can turn on it
      const at = now();
      const day = localDay(at);
      const owner = notesEnabled(botId);
      const picks = on(botId) ? picksPrompt(botId, { max: share?.picks, notesEnabled: owner }) : "";
      const resting = owner && on(botId) && dreamsLive(botId) ? readOptionalMemoryTopic(botId, RESTING_FILE) : null;
      const signature = JSON.stringify([day, owner, sources, asks?.text, share, picks, resting]);
      if (indexes.get(botId)?.signature === signature) return;
      const loaded = loadMemory(botId, { ...share, owner, now: at });
      const shown = loaded?.newest ? `${loaded.text}\n${loaded.newest}` : loaded?.text;
      const nights = parseResting(resting ?? "") ?? [];
      const index = await buildRecallIndex([...await readNoteFiles(botId, sources, loaded, share?.facts), ...(asks ? [asks] : [])], promptLines(`${shown ?? ""}\n${picks}`), shownPicks(picks), choiceHints(nights, nights.length ? parseTimeline(readMemoryTopic(botId, PICKS_FILE) ?? "").entries : []));
      if (runs.get(botId) !== run || (!on(botId) && !overflow && !ownOverflow)) {
        index.close();
        return;
      }
      drop(botId);
      indexes.set(botId, { index, nights, signature, day, owner, maxBytes: share?.maxBytes });
    } catch (error) {
      console.warn(`[memory-lookup] index failed for ${botId}: ${error instanceof Error ? error.name : "unknown"}`);
    }
  };

  const refresh = (botId: string, held = false): Promise<void> => {
    // begun anew, the build a message waits for would take twice as long
    if (!held && owed.has(botId)) return building.get(botId)!.then(() => refresh(botId));
    if (held) owed.add(botId);
    // a build still running for an earlier state must find itself replaced, whether this refresh builds or drops
    const run = (runs.get(botId) ?? 0) + 1;
    runs.set(botId, run);
    const done: Promise<void> = build(botId, run).finally(() => {
      if (building.get(botId) !== done) return;
      building.delete(botId);
      owed.delete(botId);
    });
    building.set(botId, done);
    return done;
  };

  const writeLog = (entry: LookupLog) => {
    setImmediate(() => {
      try {
        appendRotatingLog(logFile, `${JSON.stringify(entry)}\n`, LOG_MAX_BYTES);
      } catch {}
    });
  };

  // another session's count stays until this one was sent a row: a send can still be dropped, and the chat go on in the other
  const sessionMark = (botId: string, threadId: string, cursor: string) => {
    const mark = shown.get(markKey(botId, threadId));
    return mark?.cursor === cursor ? mark : { cursor, rows: new Set<string>() };
  };

  const commit = (botId: string, threadId: string): string[] => {
    const key = markKey(botId, threadId);
    const staged = pending.get(key);
    pending.delete(key);
    if (!staged) return [];
    for (const line of staged.lines) counted.get(key)!.rows.add(line);
    if (!staged.rows.length) return [];
    const mark = sessionMark(botId, threadId, staged.session);
    for (const row of staged.rows) mark.rows.add(row);
    shown.set(key, mark);
    return staged.told;
  };

  const logged = (hits: RecallHit[]) => hits.map((hit) => ({ row: hit.ref, score: Number(hit.score.toFixed(3)) }));

  const lookup = (entry: LookupLog, botId: string, threadId: string, session: string, text: string, told?: string, marks?: readonly string[], context?: RecallContext): string[] => {
    const started = clock();
    let since = started;
    const over = () => {
      const at = clock();
      entry.ms = Number((at - started).toFixed(2));
      if (at - since <= BUDGET_MS) return false;
      entry.cut = 1;
      entry.reason = "budget";
      return true;
    };
    const index = indexes.get(botId)?.index;
    if (!index) {
      entry.reason = "no-index";
      return [];
    }
    const query = searchable(userTyping(text, false));
    const extra = searchable(clippedParagraphs(text));
    const mark = sessionMark(botId, threadId, session);
    const returned = new Set(marks);
    const key = markKey(botId, threadId);
    const choices = index.choices?.(`${query} ${extra}`, context, told, returned, mark.rows) ?? [];
    const send = (picked: RecallHit[], theirs: RecallHit[] = [], shown = false) => {
      const sent = picked.flatMap((hit) => (hit.told ? [toldMark(hit.choice!.entry)] : []));
      if (context?.steer) context.steer.push(...sent);
      else if (picked.length || theirs.length) pending.set(key, {
        session,
        rows: picked.flatMap((hit) => [...(hit.choice && !hit.parts!.some((part) => part === hit.choice!.current || part === startOf(hit.choice!.current)) ? [] : [hit.key]), ...(hit.parts ?? [hit.text]).map((part) => partRow(hit.topic, part))]),
        lines: theirs.map((hit) => hit.key),
        told: sent,
      });
      if (!picked.length) {
        if (entry.reason === "no-match" && shown) entry.reason = "shown";
        return [];
      }
      entry.rows = logged(picked);
      entry.fired = true;
      entry.reason = "fired";
      return [[RECALL_HEADER, ...picked.map((hit) => `- ${hit.source}, ${hit.date}${hit.source === DREAMED_FILE ? ", moved out of the notes then, the current notes win" : ""}: ${hit.text}`)].join("\n")];
    };
    if (context?.shared || context?.steer) return send(choices);
    /** What an index has for the message; undefined once the budget is spent. */
    const search = (from: RecallIndex) => {
      const terms = from.terms(query, over, extra);
      entry.words = terms.list;
      if (over()) return undefined;
      if (!terms.list.length) entry.reason = "no-words";
      if (!terms.list.length || !from.possible(terms)) return { terms, hits: [] };
      const hits = from.hits(terms);
      entry.rows = logged(hits.slice(0, 3));
      return over() ? undefined : { terms, hits };
    };
    // one row a topic, best first, less the ones `seen`; a choice answers for its own parts
    const ranked = (hits: RecallHit[], seen: ReadonlySet<string>) => {
      const newest = new Map<string, RecallHit>();
      for (const hit of hits) if (!newest.has(hit.topic)) newest.set(hit.topic, hit);
      return [...newest.values()].filter((hit) => hit.choice || !seen.has(hit.key)).sort((a, b) => a.tier - b.tier);
    };
    const { lines } = index;
    const first = search(lines);
    if (!first) return send(choices);
    const fit = lines.matches(first.terms, first.hits);
    // the two rows 1.0.355 would send now, by its own count, go before any other the chat does not hold, so a bot never gets less than it gave
    const count = counted.get(key);
    const theirs = ranked(fit, count?.cursor === session ? count.rows : new Set()).slice(0, MAX_ROWS);
    if (theirs.length && count?.cursor !== session) counted.set(key, { cursor: session, rows: new Set() });
    const open = lines.gate(first.terms, fit, told, returned, mark.rows).filter((hit) => hit.of || !mark.rows.has(partRow(hit.topic, hit.text)));
    const owed = open.filter((hit) => theirs.some((each) => each.ref === hit.ref && each.text === hit.text));
    const best = [...owed, ...ranked(open.filter((hit) => !owed.includes(hit)), new Set())].slice(0, MAX_ROWS);
    const mustOf = (topic: string) => best.flatMap(({ of }) => (of?.row!.topic === topic ? [of] : []));
    if (over()) return send(choices);
    // a slow moment in the first search takes nothing from the second
    since = clock();
    const second = lines === index ? first : search(index);
    const passed = second === first ? open : second ? index.gate(second.terms, second.hits, told, returned, mark.rows) : [];
    const unseen = over() ? [] : ranked(passed, mark.rows).sort((a, b) => Number(a.source === DREAMED_FILE) - Number(b.source === DREAMED_FILE));
    const picked: RecallHit[] = [];
    let chars = 0;
    for (const [at, each] of unseen.entries()) {
      if (picked.length === MAX_ROWS) break;
      // a choice leaves the row after it as much as any row may need
      const next = picked.length + 1 < MAX_ROWS ? unseen[at + 1]?.text.length ?? 0 : 0;
      const room = MAX_CHARS - chars - Math.min(PIECE_MAX, next);
      const hit = each.text.length > room ? each.within?.(room)[0] : each;
      if (!hit || hit.text.length > room) continue;
      const must = mustOf(each.topic);
      picked.push(must.length ? each.within!(each.text.length > room ? room : MAX_CHARS, must)[0]! : hit);
      chars += hit.text.length;
    }
    for (const line of best) {
      const row = line.of?.row;
      if (picked.some((hit) => (row ? hit.topic === row.topic : hit.key === line.key && hit.text === line.text))) continue;
      if (!row) {
        picked.push(line);
        continue;
      }
      const { fields, current } = row.choice!;
      const must = mustOf(row.topic).sort((a, b) => Number(b.field === current) - Number(a.field === current));
      // never without the answer that counts, or its start when it is long
      if (must[0]!.field !== current && fields.includes(current)) must.unshift({ field: current, part: startOf(current) });
      picked.push(line.within!(0, must)[0]!);
    }
    return send([...choices, ...picked], theirs, Boolean(fit.length || passed.length));
  };

  return {
    refresh,
    ready(botId) {
      const saved = indexes.get(botId);
      if (!owed.has(botId) && saved && !building.has(botId) && (saved.day !== localDay(now()) || saved.owner !== notesEnabled(botId) || saved.maxBytes !== deps.share?.(botId)?.maxBytes)) void refresh(botId, true);
      if (!owed.has(botId)) return undefined;
      // a later refresh replaces the one awaited, so wait out each until the newest lands
      return (async () => {
        while (owed.has(botId)) await building.get(botId);
      })();
    },
    take(botId, threadId, cursor, text, told, marks, context) {
      if (!on(botId) && !indexes.has(botId)) return [];
      if (!context?.steer) pending.delete(markKey(botId, threadId));
      const entry: LookupLog = { at: now(), botId, words: [], rows: [], ms: 0, fired: false, reason: "no-match" };
      try {
        const notes = lookup(entry, botId, threadId, cursorKey(cursor), text, told, marks, context);
        const saved = indexes.get(botId);
        if (saved) context?.indexed?.(saved.nights, pending.get(markKey(botId, threadId))?.told ?? []);
        return notes;
      } catch {
        entry.fired = false;
        entry.rows = [];
        entry.reason = "error";
        return [];
      } finally {
        writeLog(entry);
      }
    },
    accepted: commit,
    release(botId, threadId) {
      pending.delete(markKey(botId, threadId));
    },
    shortened(botId, threadId, sessionId, active) {
      const key = markKey(botId, threadId);
      const cursor = cursorKey(sessionId);
      for (const history of [shown, counted]) {
        const held = history.get(key)?.cursor;
        if (held === cursor || (active && held === "")) history.delete(key);
      }
    },
    settled(botId, threadId, cursor) {
      const key = markKey(botId, threadId);
      commit(botId, threadId);
      // a fresh session has a cursor only once the turn that carried the lines ran
      for (const mark of [shown.get(key), counted.get(key)]) if (mark?.cursor === "") mark.cursor = cursorKey(cursor);
      return refresh(botId, true);
    },
  };
}
