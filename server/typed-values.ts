import { stoppedBeforeRead } from "../shared/open-question.ts";
import { finish, summaryBatch } from "./context-steps.ts";
import { secretLike, userTyping } from "./memory-pass.ts";
import type { Message } from "./store.ts";
import { webhookWork } from "./webhook-work.ts";

export const TYPED_VALUES_HEADER =
  "[Values the user typed, copied by Wink from their own messages, oldest first. A later line replaces an earlier one about the same thing.]";
export const SUMMARY_MAX_CHARS = 32_000;
export const VALUES_CAP_TOKENS = 4_000;

const SENTENCE_CHARS = 100;
const CHARS_BEFORE = 50;
const CHARS_AFTER = 30;
// A sentence found word for word in one of the bot messages just before is pasted bot text.
const PASTED_FROM_MESSAGES = 20;
const PASTED_MIN_CHARS = 24;

export interface TypedLine {
  /** where its message sits in the list given */
  index: number;
  line: string;
  /** a later line with the same key replaces this one */
  keys: string[];
  /** a name or pick said in words: it takes only the room the other lines leave */
  words?: true;
}

interface Rule {
  kind: string;
  pattern: RegExp;
  normal?: (match: string) => string;
  accept?: (match: string, at: number, sentence: string) => boolean;
  /** takes its text so no later rule counts the digits, but makes no line alone */
  context?: true;
}

interface Value {
  kind: string;
  value: string;
  at: number;
  end: number;
}

const MACHINE_LINE = /^\s*(?:\*\*|[-*] \*\*|#{1,6} |\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\[\d{2}:\d{2}|\d{2}:\d{2}:\d{2}\b|at \S+ \(|PS [A-Z]:\\|[A-Z]:\\[^ ]*>|\$ |\||[+-]{3} |@@ |\{"|\[\{|<\/?[a-z][\w-]*[ >]|npm (?:ERR|WARN)|error TS\d+|Traceback|File ")/;
const CODE_LINE = /^\s*(?:def \w+\(|class \w+[(:]|import \w|from [\w.]+ import |elif .+:\s*$|else:\s*$|for \w+ in .+:\s*$|while .+:\s*$|print\(|console\.\w+\(|(?:const|let|var|function) \w)/;
const LIST_MARK = /^\s*(?:[-*•]\s+|\d{1,3}[.)]\s+)/;
// No \b on the Korean half: it never fires between Hangul syllables.
// A bare "token" is a label only with an owner ("my token is") or a value holding a letter ("token: ab12"), not "max tokens: 4000".
const CREDENTIAL = /\b(?:passwords?|passcodes?|passwd|pins?|otp|2fa|mfa|one[\s-]time codes?|verification codes?|security codes?|cvv|ssn|social security|account numbers?|card numbers?|routing numbers?|private keys?|credentials?|api[\s_-]?(?:keys?|tokens?|secrets?)|(?:access|auth|bearer|refresh|oauth|client|secret|license)[\s_-]?(?:tokens?|keys?|secrets?))\b|\b(?:my|our|your|the|this)\s+(?:\w+\s+)?(?:secret|token)s?\s*(?:is\b|was\b|[:=])|\bsecrets?\s*[:=]|\btokens?\s*[:=]\s*(?=\S*[A-Za-z])|비밀\s*(?:번호|키)|비번|암호(?!화|학)|패스워드|인증\s*(?:번호|코드|키|토큰)|보안\s*코드|계좌\s*번호|카드\s*번호|주민\s*(?:등록\s*)?번호|핀\s*번호|(?:api|에이피아이)\s*(?:키|토큰)|(?:액세스|접근|시크릿)\s*(?:키|토큰)|시크릿|토큰\s*(?:값)?\s*(?:은|는|[:=])\s*(?=\S*[A-Za-z])/i;
const BARE_WORDS = /\btokens?\b|\bone[- ]time\b/gi;
// A label whose value is still to come, though the sentence holds another number ("My PIN for card 12 is").
const DANGLING = /(?:\b(?:is|was|are|were)|[:=]|[은는])\s*$/i;

/** This file's labels and every one the memory pass screens for, but a bare "token" or "one time" only by CREDENTIAL's narrower rules. */
const credential = (sentence: string) => CREDENTIAL.test(sentence) || secretLike(sentence.replace(BARE_WORDS, " "));

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const UNIT = "(?:%|percent|minutes?|hours?|days?|weeks?|months?|years?|seconds?|k|m|b|bn|ms|s|sec|secs|min|mins|h|hr|hrs|x|gb|mb|kb|tb|px|pt|fps|usd|krw|won|원|만원|억|달러|개|명|번|시간|분|초|일|주|개월|년|살|세)";

/** 3/4 reads as a date only when both halves can be a month and a day. */
function datelike(match: string): boolean {
  const parts = /^(\d{1,2})[/-](\d{1,2})$/.exec(match);
  if (!parts) return true;
  if (match === "24/7" || (parts[1]!.length === 1 && parts[2]!.length === 1)) return false;
  const first = Number(parts[1]);
  const second = Number(parts[2]);
  return (first >= 1 && first <= 12 && second >= 1 && second <= 31) || (first >= 1 && first <= 31 && second >= 1 && second <= 12);
}

const lower = (match: string) => match.toLowerCase();
const unquote = (match: string) => match.replace(/^["“']/, "");
/** No quote left open before the match: a value may open its own quote ("codenamed \"snow-glass\""). */
function unquoted(_match: string, at: number, sentence: string): boolean {
  const before = sentence.slice(0, at);
  return (before.match(/"/g)?.length ?? 0) % 2 === 0 && (before.match(/“/g)?.length ?? 0) <= (before.match(/”/g)?.length ?? 0);
}
const amount = (match: string) => match.replace(/[\s,]/g, "").toLowerCase();

// Ordered: an earlier rule takes its text, so a later one never counts the same digits again.
const RULES: Rule[] = [
  { kind: "url", pattern: /https?:\/\/[^\s<>"')\]]+/g, normal: (match) => match.replace(/[.,;:!?]+$/, "") },
  { kind: "email", pattern: /[\w.+-]+@[\w-]+\.[\w.-]*\w/g, normal: lower },
  {
    kind: "date",
    pattern: new RegExp(`\\b\\d{4}-\\d{1,2}-\\d{1,2}(?:[T ]\\d{1,2}:\\d{2}(?::\\d{2})?)?\\b|\\b${MONTH}\\.? \\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?\\b|\\b\\d{1,2}(?:st|nd|rd|th)? ${MONTH}\\b|\\b\\d{1,2}[\\/-]\\d{1,2}(?:[\\/-]\\d{2,4})?\\b|\\d{1,2}월\\s?\\d{1,2}일`, "gi"),
    normal: lower,
    accept: datelike,
  },
  { kind: "time", pattern: /\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:am|pm)?\b|\b\d{1,2}\s?(?:am|pm)\b|(?:(?:오전|오후)\s?)?(?<!\d)\d{1,2}시(?!간)(?:\s?\d{1,2}분)?/gi, normal: (match) => match.toLowerCase().replace(/\s/g, "") },
  { kind: "version", pattern: /\bv?\d+\.\d+\.\d+(?:\.\d+)?\b/g, normal: (match) => match.replace(/^v/, "") },
  { kind: "ref", pattern: /#\d{2,}\b/g },
  { kind: "file", pattern: /\b[\w.-]+\.(?:tsx?|mjs|cjs|jsx?|json|md|ps1|py|css|html|ya?ml|csv|db|txt|png|jpe?g|svg|toml|sh|exe|pdf|docx?|xlsx?|log|zip|mp4|mov|mkv|webm|mp3|wav|gif|webp)\b/gi, context: true },
  { kind: "code", pattern: /\b[A-Z][A-Z0-9]{1,}(?:-[A-Z0-9]+)+\b/g },
  { kind: "ident", pattern: /\b(?:[a-z]+(?:[A-Z][a-z0-9]+)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+|[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+)\b/g, context: true },
  { kind: "money", pattern: /(?:[$₩€£]\s?\d{1,3}(?:,\d{3})+(?:\.\d+)?|[$₩€£]\s?\d+(?:\.\d+)?)(?:\s?(?:k|m|b|bn|million|billion|thousand)\b)?/gi, normal: amount },
  { kind: "quantity", pattern: /\b\d+\s?[x×]\s?\d+\b/g, normal: amount },
  { kind: "quantity", pattern: new RegExp(`(?<![\\w.\\/\\\\:#@-])-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?\\s?${UNIT}(?![A-Za-z])`, "gi"), normal: amount },
  { kind: "id", pattern: /\b(?=[A-Za-z0-9.-]*\d)(?=[A-Za-z0-9.-]*[A-Za-z])[A-Za-z]{1,12}[-.]?\d[A-Za-z0-9]*(?:[-.][A-Za-z0-9]+)*\b|\b[0-9a-f]{7,40}\b(?<=[a-f][0-9a-f]*)(?<=\d[0-9a-f]*)/g, normal: lower },
  // A colon after the digits is a label ("Note 12:"), not a value. A minus is a sign only after no word, so "10-20" stays unsigned.
  { kind: "number", pattern: /(?<![\w./\\:#@-])-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\w/\\:-]|\.\d)/g, normal: (match) => match.replace(/,/g, "") },
];

// A name, codename or pick said in words has no digits to catch it by, so each rule needs the words that state it.
// They read what the rules above leave and never inside a quote, so a quoted example or a bot's words stay out.
const NAME_START = "[\"“']?(?!(?:a|an|by|for|from|in|on|at|to|with|when|if|after|before|once|out|up|something|anything|nothing|whatever)\\b)";
const WORD_RULES: Rule[] = [
  { kind: "name", pattern: new RegExp(`(?<=\\b(?:is|was|are|were|be|been|being|gets?|got)\\s+(?:called|named|nicknamed|codenamed)\\s+|\\bcodename(?:\\s+for\\s+[^.,;!?]{1,40}?)?\\s+is\\s+)${NAME_START}(?:the\\s+)?[A-Za-z][\\w'-]*(?:\\s+[A-Z][\\w'-]*){0,2}`, "g"), normal: unquote, accept: unquoted },
  { kind: "name", pattern: /(?<=\b(?:I|we|they)\s+call\s+(?:it|him|her|them|this|that|(?:the|our|my|this)(?:\s+[a-z][\w'-]*){1,3})\s+)[A-Z][\w'-]*(?:\s+[A-Z][\w'-]*){0,2}/g, accept: unquoted },
  { kind: "name", pattern: /(?<=\b(?:[Mm]y|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir)\s+name\s+is\s+)[A-Z][\w'-]*(?:\s+[A-Z][\w'-]*){0,2}/g, accept: unquoted },
  // A Title Case run only as what something "is", whole and not before a version: "the contact is Marisol Okafor", not a heading or "Claude Opus 5.6".
  { kind: "name", pattern: /(?<=\b(?:is|was)\s+)[A-Z][a-z]+(?: [A-Z][a-z]+)+\b(?!\s+(?:[A-Z][a-z]|\d))/g, accept: unquoted },
  // A pick or favorite only as its own clause, so "it is false that my favorite is green" stays out.
  { kind: "pref", pattern: /(?<=(?:^|[:;(]\s*)(?:[Tt]he|[Oo]ur|[Mm]y)\s+[\w ]{1,40}?\s+(?:I|we)\s+(?:picked|chose|prefer|went\s+with|settled\s+on|agreed\s+on)\b[^.!?]{0,30}?\s(?:is|was|are)\s+)[a-z][\w'-]*(?:\s+[a-z][\w'-]*)?/g, accept: unquoted },
  { kind: "pref", pattern: /(?<=(?:^|[:;(]\s*)(?:[Mm]y|[Oo]ur)\s+(?:favou?rite|preferred)\s+[\w ]{1,30}?\s+(?:is|are)\s+)[A-Za-z][\w'-]*(?:\s+[\w'-]+)?/g, accept: unquoted },
];

const SHORT_KINDS = new Set(["number", "quantity", "money", "time", "date"]);
const FILLER = new Set("is are was were be to of in on at by for the an and or but so if it its we you me my our this that with from as do did does has have had not no yes ok okay lol btw pls please just like".split(" "));

const spaced = (text: string) => text.replace(/\s{2,}|[^\S ]/g, " ");
const flat = (text: string) => spaced(text.toLowerCase()).trim();
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const pad = (value: number) => String(value).padStart(2, "0");
const copiedFrom = (message: Message) => message.role === "user" && message.kind === "text" && !message.from &&
  !message.comm && !message.origin && !message.quick && !message.queued && !stoppedBeforeRead(message) && !webhookWork(message);

/** A credential label with no value of its own ("My PIN:") takes the next sentence with it, even across lines. */
function* sentences(text: string) {
  let held = false;
  for (const line of text.split(/\n+/)) {
    const noise = MACHINE_LINE.test(line) || CODE_LINE.test(line);
    for (const sentence of line.replace(LIST_MARK, "").split(/(?<=[.!?。])\s+/).map((part) => part.trim()).filter(Boolean)) {
      yield !held && !noise ? sentence : undefined;
      held = credential(sentence) && ((!valuesIn(sentence).values.length && !/«redacted \d+ chars»/.test(sentence)) || DANGLING.test(sentence));
    }
  }
}

/** The values the first rules find, then the names and picks in what they leave. */
function valuesIn(sentence: string) {
  let rest = sentence;
  const read = (rules: Rule[]) => {
    const found: Value[] = [];
    for (const { kind, pattern, normal, accept, context } of rules) {
      rest = rest.replace(pattern, (match: string, at: number) => {
        if (accept && !accept(match, at, sentence)) return match;
        if (!context) found.push({ kind, value: normal ? normal(match) : match, at, end: at + match.length });
        return " ".repeat(match.length);
      });
    }
    return found
      .filter((value) => value.kind !== "number" || value.value.replace(/\D/g, "").length >= 2)
      .sort((a, b) => a.at - b.at);
  };
  const values = read(RULES);
  return { values, words: read(WORD_RULES) };
}

/** A short number is told apart by the word next to it, a long one by the word it follows: the same digits about another thing are another fact. */
function keysOf(sentence: string, values: Value[]): Map<Value, string> {
  let words = sentence;
  for (const value of values) words = `${words.slice(0, value.at)}${" ".repeat(value.end - value.at)}${words.slice(value.end)}`;
  return new Map(values.map((value) => {
    const key = `${value.kind === "money" || value.kind === "quantity" ? "amount" : value.kind}:${value.value}`;
    if (!SHORT_KINDS.has(value.kind)) return [value, key];
    const next = /^\s*([A-Za-zㄱ-힝]{2,})/.exec(words.slice(value.end))?.[1]?.toLowerCase();
    if (value.value.replace(/\D/g, "").length >= 4) {
      const subject = words.slice(0, value.at).toLowerCase().match(/[a-zㄱ-힝]{2,}/g)?.filter((word) => !FILLER.has(word)).at(-1);
      return [value, `${key}|${subject ?? (next && !FILLER.has(next) ? next : "")}`];
    }
    const previous = /([A-Za-zㄱ-힝]{2,})[\s:=#(-]*$/.exec(words.slice(0, value.at))?.[1]?.toLowerCase();
    const near = next && !FILLER.has(next) ? next : previous && !FILLER.has(previous) ? previous : next ?? previous ?? "";
    return [value, `${key}|${near}`];
  }));
}

/** The whole sentence, or the part around each run of values when it is long. */
function clips(sentence: string, values: Value[]): Array<{ text: string; values: Value[] }> {
  if (sentence.length <= SENTENCE_CHARS) return [{ text: sentence, values }];
  const runs: Value[][] = [];
  for (const value of values) {
    const run = runs.at(-1);
    if (run && value.at - run.at(-1)!.end <= CHARS_BEFORE + CHARS_AFTER) run.push(value);
    else runs.push([value]);
  }
  return runs.map((run) => {
    const first = run[0]!;
    const last = run.at(-1)!;
    let from = Math.max(0, first.at - CHARS_BEFORE);
    let to = Math.min(sentence.length, last.end + CHARS_AFTER);
    if (from > 0) {
      const space = sentence.indexOf(" ", from);
      if (space >= 0 && space < first.at) from = space + 1;
    }
    if (to < sentence.length) {
      const space = sentence.lastIndexOf(" ", to);
      if (space > last.end) to = space;
    }
    return { text: `${from > 0 ? "…" : ""}${sentence.slice(from, to).trim()}${to < sentence.length ? "…" : ""}`, values: run };
  });
}

/** One line per sentence the user typed that holds a number, id, amount, date, time, address or version, oldest first. */
export function typedValueLines(messages: readonly Message[], excludeIds: ReadonlySet<string> = new Set()): TypedLine[] {
  return finish(typedLineSteps(messages, excludeIds));
}

type Said = { sentence: string; entries: Array<Omit<TypedLine, "index">> };
const saidBy = new WeakMap<Message, { text: string; said: Said[] }>();

/** What one typed row states, kept with the row: a long chat's thousands of lines held the server ~600 ms each time they were read. */
export function* saidSteps(message: Message): Generator<void, readonly Said[]> {
  const { text } = message;
  if (!text || !copiedFrom(message)) return [];
  const known = saidBy.get(message);
  if (known?.text === text) return known.said;
  const said: Said[] = [];
  const batch = summaryBatch();
  for (const sentence of sentences(userTyping(text, false))) {
    if (batch(sentence)) yield;
    if (!sentence) continue;
    const { values, words } = valuesIn(sentence);
    if ((!values.length && !words.length) || credential(sentence)) continue;
    const entries: Said["entries"] = [];
    for (const [found, extra] of [[values, false], [words, true]] as const) {
      if (!found.length) continue;
      const keys = keysOf(sentence, found);
      for (const clip of clips(sentence, found)) {
        const names = clip.values.map((value) => keys.get(value)!);
        const entry: Said["entries"][number] = { line: spaced(clip.text), keys: names.length === 1 ? names : [...new Set(names)] };
        if (extra) entry.words = true;
        entries.push(entry);
      }
    }
    said.push({ sentence, entries });
  }
  saidBy.set(message, { text, said });
  return said;
}

export function* typedLineSteps(messages: readonly Message[], excludeIds: ReadonlySet<string> = new Set()): Generator<void, TypedLine[]> {
  const lines: TypedLine[] = [];
  const recent: Array<{ text: string; flat?: string }> = [];
  const full = summaryBatch();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (full(message.text)) yield;
    if (message.kind !== "text" || !message.text || excludeIds.has(message.id)) continue;
    if (message.role === "bot") {
      recent.push({ text: message.text });
      if (recent.length > PASTED_FROM_MESSAGES) recent.shift();
      continue;
    }
    const date = new Date(message.at);
    const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    for (const { sentence, entries } of yield* saidSteps(message)) {
      if (sentence.length >= PASTED_MIN_CHARS) {
        const said = flat(sentence);
        if (recent.some((reply) => (reply.flat ??= flat(reply.text)).includes(said))) continue;
      }
      for (const entry of entries) lines.push({ index, ...entry, line: `- ${day} ${entry.line}` });
    }
  }
  return lines;
}

/**
 * The block within maxBytes: a value stays with its newest line and the oldest lines fall off first. Same lines, same bytes.
 * Names and picks fill what the other lines leave of it plus wordBytes, so they never push out a line the block would keep without them.
 */
export function typedValuesBlock(lines: readonly TypedLine[], maxBytes: number, wordBytes = 0): string {
  return finish(typedBlockSteps(lines, maxBytes, wordBytes));
}

export function* typedBlockSteps(lines: readonly TypedLine[], maxBytes: number, wordBytes = 0): Generator<void, string> {
  interface Kept {
    order: number;
    line: string;
    keys: Set<string>;
    bytes: number;
  }
  const note = (leftOut: number) => (leftOut ? bytes(`[${leftOut} older lines left out]`) + 1 : 0);
  /** Adds lines oldest first after fixed bytes and left-out lines, dropping the oldest of them while over limit and more than keep remain. */
  function* fill(limit: number, fixedBytes: number, fixedLeftOut: number, shown?: Set<string>) {
    const keep = shown ? 0 : 1;
    const kept = new Set<Kept>();
    const owner = new Map<string, Kept>();
    let used = fixedBytes;
    let leftOut = 0;
    const size = () => used + note(fixedLeftOut + leftOut);
    const remove = (entry: Kept) => {
      kept.delete(entry);
      for (const key of entry.keys) if (owner.get(key) === entry) owner.delete(key);
      used -= entry.bytes;
    };
    for (let order = 0; order < lines.length; order++) {
      if (order && order % 256 === 0) yield;
      const { line, keys, words } = lines[order]!;
      if (shown ? !words || shown.has(line) : words) continue;
      const entry = { order, line, keys: new Set(keys), bytes: bytes(line) + 1 };
      for (const key of entry.keys) {
        const earlier = owner.get(key);
        owner.set(key, entry);
        if (!earlier || !kept.has(earlier)) continue;
        earlier.keys.delete(key);
        if (!earlier.keys.size) remove(earlier);
      }
      kept.add(entry);
      used += entry.bytes;
      // The first removal adds the left-out note, so size() can grow before it shrinks.
      while (size() > limit && kept.size > keep) {
        remove(kept.values().next().value!);
        leftOut += 1;
      }
    }
    return { kept, used, leftOut, fits: size() <= limit };
  }
  const first = yield* fill(maxBytes, bytes(TYPED_VALUES_HEADER), 0);
  if (first.kept.size && !first.fits) return "";
  const shown = new Set([...first.kept].map((entry) => entry.line));
  const words = yield* fill(maxBytes + wordBytes, first.used, first.leftOut, shown);
  const [kept, leftOut] = words.fits ? [[...first.kept, ...words.kept], first.leftOut + words.leftOut] : [[...first.kept], first.leftOut];
  if (!kept.length) return "";
  return [TYPED_VALUES_HEADER, ...(leftOut ? [`[${leftOut} older lines left out]`] : []), ...kept.sort((a, b) => a.order - b.order).map((entry) => entry.line)].join("\n");
}

/** A summary's own text: the values block is rebuilt at every write, never read back. */
export function withoutTypedValues(summary: string): string {
  const at = summary.lastIndexOf(`\n${TYPED_VALUES_HEADER}\n`);
  return at < 0 ? summary : summary.slice(0, at).trimEnd();
}

export function summaryWithValues(stored: string, coveredIndex: number, lines: readonly TypedLine[]): string | undefined {
  return finish(summaryWithValuesSteps(stored, coveredIndex, lines));
}

export function* summaryWithValuesSteps(stored: string, coveredIndex: number, lines: readonly TypedLine[]): Generator<void, string | undefined> {
  const text = withoutTypedValues(stored);
  const room = Math.min(VALUES_CAP_TOKENS * 3, SUMMARY_MAX_CHARS - text.length - 2);
  const covered = yield* typedBlockSteps(lines.filter(({ index }) => index <= coveredIndex), VALUES_CAP_TOKENS * 3);
  if (covered && Buffer.byteLength(covered, "utf8") > room) return undefined;
  const head = covered || TYPED_VALUES_HEADER;
  const kept = new Set(head.split("\n"));
  const newer = lines.filter(({ index }) => index > coveredIndex);
  const fitted = yield* typedBlockSteps(newer, room - Buffer.byteLength(head, "utf8") + Buffer.byteLength(TYPED_VALUES_HEADER, "utf8"));
  // Rooms read only this field, so a newer value with no room sends the turn down the summarizer path.
  if (fitted !== (yield* typedBlockSteps(newer, Infinity))) return undefined;
  const later = fitted.split("\n").filter((line) => line.startsWith("- ") && !kept.has(line));
  const block = later.length ? [head, ...later].join("\n") : covered;
  return block ? `${text}\n\n${block}` : stored;
}

const sources = new WeakMap<Message, { summary: string; rows: [number, Message][] }>();
const byPath = new WeakMap<readonly Message[], Map<string, number>>();
// Two PCs can write different local dates for the same sentence.
const wordsOf = (line: string) => line.replace(/^- \d\d-\d\d /, "");

/** A replay can copy lines from below the summary. Only their source rows prove they still belong to this branch. */
export const standingSummary = (messages: readonly Message[], row: Message, summary: string) => finish(standingSteps(messages, row, summary));

export function* standingSteps(messages: readonly Message[], row: Message, summary: string): Generator<void, string> {
  const body = withoutTypedValues(summary);
  if (body === summary) return summary;
  const known = sources.get(row);
  if (known?.summary === summary && known.rows.every(([index, source]) => messages[index] === source)) return summary;

  const lines = summary.slice(body.length).trim().split("\n").slice(1);
  const wanted = new Set(lines.filter((line) => line.startsWith("- ")).map(wordsOf));
  let found = byPath.get(messages);
  if (!found) {
    found = new Map();
    const full = summaryBatch();
    for (let index = messages.length - 1; index >= 0 && found.size < wanted.size; index--) {
      const message = messages[index]!;
      if (full(message.text)) yield;
      if (message.text && wanted.has(message.text) && copiedFrom(message)) found.set(message.text, index);
    }
    if (found.size !== wanted.size) {
      found = new Map((yield* typedLineSteps(messages)).map(({ line, index }) => [wordsOf(line), index]));
      if (Object.isFrozen(messages)) byPath.set(messages, found);
    }
  }
  const indices = [...wanted].map((line) => found.get(line)).filter((index) => index !== undefined);
  if (indices.length === wanted.size) {
    sources.set(row, { summary, rows: indices.map((index) => [index, messages[index]!]) });
    return summary;
  }
  if (!indices.length) return body;
  const kept = lines.filter((line) => !line.startsWith("- ") || found.has(wordsOf(line)));
  return `${body}\n\n${TYPED_VALUES_HEADER}\n${kept.join("\n")}`;
}
