import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { answerPrefix, stoppedBeforeRead } from "../shared/open-question.ts";
import { pathPlaces, rowKind } from "../shared/path-rows.ts";
import { askCard } from "./ask-user.ts";
import { writeFileAtomic } from "./atomic.ts";
import { coldLoad } from "./cold-thread.ts";
import type { ProviderInstance } from "./contracts.ts";
import { exhaustedWindow, isAgyTextModel, usageLimitFromError } from "./drivers/rate-limits.ts";
import { SignInRequired } from "./drivers/engine-errors.ts";
import { deskNotes, newestOf, noteKey } from "./memory-desk.ts";
import { rememberNoted, type NotedFile } from "./memory-noted.ts";
import { createMainOrders, orderDue } from "./main-order.ts";
import { MEMORY_SAVE_TOOL } from "./memory-save.ts";
import { saveReport } from "./pick-results.ts";
import { asking, cardAnswer, labeledOptions, offersOption, QUOTE_LABEL, replyTurns, validatePickBinding, withoutBlocks, type PickBinding, type ReplyPictures } from "./pick-sources.ts";
import { applyPicks, cardOver, currentPicks, KEY_MAX, LABELED, onceAnswer, onHold, parseTimeline, renderTimeline, PICKED_MAX, PICKS_FILE, PICK_RECOMMENDATION, pickKey, pickKeysList, RULE, sameOption, TALK_CHOICE, type PickChange, type PickEntry, type Picture } from "./picks.ts";
import { lessonNote } from "../shared/lesson-note.ts";
import { loadProfileSyncSettings } from "./profile-sync.ts";
import type { RateLimitsMap } from "./rate-limits-store.ts";
import { choiceWord } from "./recall-row.ts";
import { redactRoomMemory, redactSecretsInText } from "./redact.ts";
import { typedByHost } from "./replies.ts";
import { secretLike, VALUE_PATTERNS } from "./secret-like.ts";
import type { Message, Store, StoreChange } from "./store.ts";
import { chatSyncBotId } from "./thread-sync.ts";
import { startTurnTrace, type UsageObserver } from "./turn-timing.ts";
import { webhookWork } from "./webhook-work.ts";
import {
  appendLines,
  editOverflowRows,
  ensureWorkspace,
  loadMemory,
  MEMORY_LOAD_BYTES,
  MEMORY_SEED,
  OVERFLOW_FILE,
  OVERFLOW_HEAD,
  pastBudget,
  rawRevision,
  readMemoryTopic,
  REPLACED_FILE,
  savedNotes,
  saveMemoryFile,
  shownMemory,
} from "./workspace.ts";

const IDLE_MS = 3 * 60_000;
const BATCH_MESSAGES = 8;
const MAX_PASSES = 2;
const PASS_TIMEOUT_MS = 120_000;
const SAVE_DELAY_MS = 1_000;
const MAX_PENDING = 200;
const QUOTE_MAX = 120;
const FACT_MAX = 200;
const DECISION_MAX = 100;
const CONTEXT_MAX = 400;
const OPTIONS_MAX = 6;
const SHORT_ANSWER = 6;
const SUMMARY_MAX = 120;
const OLDER_BYTES = 400;
const STATE_FILE = "memory-pass.json";
// A helper limit that named no reset holds notes for the shortest subscription
// window: a spent window is back by then, and a throttle long over.
const BARE_LIMIT_MS = 5 * 60 * 60_000;

const namesCard = rowKind((row: Message) => Boolean(row.answersCard || row.text?.startsWith("Re: “")));

const listSchema = z.union([z.array(z.string()), z.string()]).nullish();
const factSchema = z.object({
  kind: z.string().nullish(), fact: z.string(), quote: z.string(), replaces: z.union([z.string(), z.tuple([z.string()]).transform(([row]) => row)]).nullish(),
  key: z.string().nullish(), over: listSchema, picture: z.string().nullish(), over_pictures: listSchema,
  message_id: z.string().nullish(), question_id: z.string().nullish(),
});
// A pending append identifies whole rows on replay, never who wrote a matching prefix.
const wroteSchema = z.object({ side: z.boolean().optional(), text: z.string(), retired: z.array(z.string()).optional() });
const pastSchema = z.object({ text: z.string(), row: z.string(), by: z.string(), times: z.number(), landed: z.boolean().optional() });
const stateSchema = z.object({
  host: z.string().optional(),
  threads: z.record(z.string(), z.array(z.string())),
  // a held batch as accepted, so a restart lands it as it was, on the day it was noted
  held: z.record(z.string(), z.object({
    ids: z.array(z.string()),
    at: z.number().optional(),
    notes: z.array(z.object({ line: z.string(), replaces: z.string().optional(), beside: z.string().optional(), kind: z.enum(["decision", "tweak"]).optional(), quote: z.string().optional(), again: z.boolean().optional() })),
    picked: z.boolean().optional(),
    wrote: z.array(wroteSchema).optional().catch(undefined),
  })).optional().catch(undefined),
  // restored from another PC: left to it once this copy syncs the bot's chats
  foreign: z.record(z.string(), z.array(z.string())).optional(),
  orders: z.record(z.string(), orderDue).optional(),
  // cards the bot closed as answered in chat after their reply's pass, still to be filed
  owed: z.record(z.string(), z.array(z.string())).optional(),
  // history lines of replaced rows, until the files show their save; times: how often the history told the same before
  past: z.record(z.string(), z.array(pastSchema)).optional().catch(undefined),
});

export type NoteGenerator = ((prompt: string, signal: AbortSignal, onUsage?: UsageObserver, timeoutMs?: number, system?: string) => Promise<string>) & { engine?: string };
/** quote is empty when the note-taker named only the message; untrue: a second question settled that the words outdate the line in `replaces`; until: a later fact of the same save that outdates this one. */
export type Fact = z.infer<typeof factSchema> & { untrue?: boolean; until?: Fact };
export type Note = { line: string; replaces?: string; kind?: "decision" | "tweak"; pick?: PickChange };
/** A user line, with the end of the bot's reply before it when the line is short, the pictures the bot showed before it, and the user's own attached images; typedAnswer: a card answer in the user's typed words, not a press of one of its own options; cardOnly: filed under its card in code, never sent to the note-taker. */
export type UserLine = Partial<ReplyPictures> & { text: string; id?: string; files?: string[]; at?: number; tap?: boolean; typedAnswer?: boolean; cardOnly?: boolean; revises?: boolean; thread?: string; repliedTo?: string; contextFrom?: string; priorFrom?: string };
// quote: the user's words it came from, so a restart checks it against MEMORY.md as a retry does; beside: the overflow row it corrects
// again: the overflow file ends on it already, so it is not written, but it takes its room as said
type HeldNote = Note & { quote?: string; beside?: string; again?: boolean };

export interface MemoryPassDeps {
  store: Pick<Store, "onChange" | "messagesFor" | "onActivePath" | "groupByThread" | "botByThread" | "appendMessage"> & Partial<Pick<Store, "bot" | "importingSync" | "activePathBack" | "rowsFrom" | "row">> & (Pick<Store, "adopt" | "loaded"> | { loaded?: undefined });
  /** The selected account's one-shot call, if it can run. */
  generate(botId: string): NoteGenerator | null;
  /** The bot's Auto notes switch, read live. */
  enabled(botId: string): boolean;
  busy(botId: string, threadId: string): boolean;
  isRoomTask?(threadId: string): boolean;
  /** MEMORY.md took notes in, so an older one may no longer load. */
  onSaved?(botId: string): void;
  ownerChat?(botId: string, threadId: string): boolean;
  dataDir: string;
  /** This PC; pending ids restored from another PC stay that PC's work while this copy syncs chats with it. */
  host?: string;
  now?(): number;
}

export interface MemoryPass {
  mainOrder(threadId: string): string;
  onProbed(): void;
  /** Call when a 1:1 turn settles; `flush` runs the pass now, before the engine compacts. */
  onSettled(botId: string, threadId: string, flush?: boolean): void;
  onTurn(botId: string): void;
  /** Call after a config change: bots switched off drop pending ids and any running pass. */
  onConfigChanged(): void;
  /** Resolves once no pass is running. */
  idle(): Promise<void>;
  dispose(): void;
}

type NoteInstance = Pick<ProviderInstance, "driverKind" | "enabled" | "generateText" | "textModel"> & { instanceId?: string };
export type NoteLimits = { limits: RateLimitsMap; save(): void; signedOut?: Set<string> };

function helperOff(id: string | undefined, textModel: string | undefined, usage?: NoteLimits, now = Date.now()): boolean {
  const report = id && usage ? usage.limits.get(id) : undefined;
  // a window spent in one pool while the helper's own pool still has room: the helper's own rejection decides
  // a week of one model family, seven_day_opus, holds no other family's helper
  const others = (window: string) => window.startsWith("seven_day_") && !textModel?.includes(window.slice("seven_day_".length));
  const spent = report?.windows?.some((w) => !others(w.id) && (!w.otherPoolLeft || !isAgyTextModel(textModel)) && exhaustedWindow([w], now));
  return Boolean(spent || (report?.noteLimit?.resetsAt ?? 0) > now || (id && usage?.signedOut?.has(id)));
}

export function noteGenerator(
  instances: readonly NoteInstance[],
  account?: { instanceId: string; available: boolean },
  own?: NoteInstance | null,
  usage?: NoteLimits,
): NoteGenerator | null {
  const helper = own !== undefined ? own : account && !account.available ? null
    : instances.find((instance) => (!account || instance.instanceId === account.instanceId) && instance.driverKind === "claudeAgent" && instance.enabled && instance.generateText);
  if (!helper?.enabled || !helper.generateText) return null;
  const id = helper.instanceId;
  if (helperOff(id, helper.textModel, usage)) return null;
  const generate: NoteGenerator = async (prompt, signal, onUsage, timeoutMs = PASS_TIMEOUT_MS, system) => {
    try {
      const separate = system && helper.driverKind === "claudeAgent";
      return await helper.generateText!(system && !separate ? `${system}\n\n${prompt}` : prompt, { signal, timeoutMs, ephemeral: true, lean: true, ...(onUsage ? { onUsage } : {}), ...(separate ? { system } : {}) });
    } catch (error) {
      const limit = !signal.aborted && error instanceof Error && usageLimitFromError(error, true);
      if (limit && id && usage) {
        const previous = usage.limits.get(id);
        usage.limits.set(id, { windows: [], observedAt: new Date().toISOString(), ...previous, noteLimit: { resetsAt: limit.resetsAt ?? Date.now() + BARE_LIMIT_MS } });
        usage.save();
      } else if (id && !signal.aborted && helperUnavailable(error)) usage?.signedOut?.add(id);
      throw error;
    }
  };
  return Object.assign(generate, { engine: helper.driverKind.replace(/Agent$/, "") });
}

/** A user row typed on this PC into the chat, not a bot, routine, peer, draft or attachment. */
export function eligibleRow(message: Message | undefined, { roomTask = false, allowQueued = false } = {}): message is Message & { text: string } {
  return Boolean(
    message && message.role === "user" && message.kind === "text" && message.text !== undefined && !webhookWork(message) &&
      !message.guest && (!roomTask || message.guest === false) && (!message.author || message.author.kind === "host") &&
      !message.from && !message.origin && !message.comm && !message.image && !message.hasImage &&
      (allowQueued || !message.queued) && !stoppedBeforeRead(message),
  );
}

export { withoutBlocks };

/** The words without what the composer saw pasted into their row; a pasted link, path or name of one word stays in the sentence typed around it. */
function withoutPastes(words: string, { text = "", pasted = [] }: Pick<Message, "text" | "pasted">): string {
  return pasted.map(([from, to]) => text.slice(from, to)).filter((part) => /\s/.test(part)).reduce((left, part) => left.replace(part, () => ""), words);
}

/** The user's own typing: pastes, attachments, code, quotes and long blocks cut; empty when it looks sensitive, unless the caller screens each line. Card answers and orders have their own length limits. */
export function userTyping(text: string, dropSensitive = true, keepImages = false, whole?: "option" | "answer" | "order"): string {
  const attached = text.replace(/<attached-(image|file)\b[^>]*\/>/gi, (tag, kind) => keepImages && kind.toLowerCase() === "image" ? tag : "");
  const typed = whole === "option" ? attached : withoutBlocks(attached);
  // a quote of earlier chat is screened apart from the user's own words, so a secret it carries costs only the quote
  const own = whole === "answer" ? typed.replace(QUOTE_LABEL, "") : typed;
  // the whole message: a label and its value can sit in different paragraphs
  if (dropSensitive && secretValue(own)) return "";
  if (whole === "option") return redactSecretsInText(typed.trim());
  if (whole === "answer") return redactSecretsInText(typed.replace(QUOTE_LABEL, (quote) => dropSensitive && secretValue(`${own}\n${quote}`) ? "" : quote).trim());
  const unwrapped = typed.replace(/(?<!=)"[^"\n]{81,}"|“[^”\n]{81,}”|'[^'\n]{81,}'/g, "");
  const kept = unwrapped
    .split(/\n\s*\n/)
    .filter((paragraph) => whole === "order" || (paragraph.length <= 400 && paragraph.split("\n").length <= 6))
    .map((paragraph) => paragraph.split("\n").filter((line) => !line.trimStart().startsWith(">")).join("\n").trim())
    .filter(Boolean);
  return redactSecretsInText(kept.join("\n\n"));
}

const CONTEXT_TAGS = /<\/?(?:context|user_lines|notes|picks|pictures|source|prior)\b[^>]*>/gi;

/** The end of the bot's reply, as plain text that cannot close or open a prompt block. */
function replyContext(text: string): string {
  const plain = redactSecretsInText(
    text.replace(/(^|\n)(```|~~~)[\s\S]*?(\n\2[^\n]*|$)/g, "$1").replace(CONTEXT_TAGS, " ").replace(/\s+/g, " ").trim(),
  );
  return plain.length > CONTEXT_MAX ? plain.slice(-CONTEXT_MAX).trimStart() : plain;
}

const ATTACHED = /<attached-image\s+path="([^"]*)"(?:\s+[a-z]+="[^"]*")*\s*\/?>/g;

/** The images the user attached to a row. */
export function attachedImages(text: string): string[] {
  const typed = userTyping(text, false, true);
  return [...new Set([...typed.matchAll(ATTACHED)].map((match) => match[1]!.replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")).filter(Boolean))];
}

const promptPictures = (pictures: Picture[]) => pictures.map(({ path, caption }) =>
  (caption ? `${path} (${caption})` : path).replace(CONTEXT_TAGS, " ")).join("\n");

const from = (name?: string) => (name ? ` from="${name.replace(/"/g, "'")}"` : "");

const promptLine = ({ id, questionId, text, context, pictures, prior, repliedTo, contextFrom, priorFrom }: UserLine) =>
  [
    ...(id ? [`<source message_id="${id}" question_id="${questionId ?? id}" />`] : []),
    ...(prior ? [`<prior question_id="${prior.questionId}"${from(priorFrom)}>\n${[prior.context, promptPictures(prior.pictures)].filter(Boolean).join("\n")}\n</prior>`] : []),
    ...(context ? [`<context${from(contextFrom)}>${context}</context>`] : []),
    ...(pictures?.length ? [`<pictures>\n${promptPictures(pictures)}\n</pictures>`] : []),
    ...(repliedTo ? [`The user replied to ${repliedTo}:`] : []),
    text,
  ].join("\n");

export function notePrompt(notes: string, lines: UserLine[], picks = "", older: string[] = []): string {
  return [
    "You pick durable facts and decisions out of the user's own chat messages, for their notes file.",
    "",
    "Rules:",
    "- Use only USER LINES. Never guess, infer or add anything they did not say.",
    "- Keep facts that stay true: who they are, their age, languages, tools they use, likes and dislikes, how they want things done.",
    "- Keep the user's certainty words. \"I think I'll move to bun\" is \"Thinks of moving to bun\", never \"Uses bun\". A guess, a plan or someone else's claim stays one.",
    "- Skip one-off requests that are not tweaks, questions, task details, and anything CURRENT NOTES already says.",
    "- What the user asks you to remember or put in your memory is always kept, in their own words.",
    "- A decision is a choice the user made between options, or a direction they set for how something should look or work. Keep it only if it will still matter next time that thing comes up.",
    "- goal: something the user wants built or reached, with its spec, like \"Glasses: person brief, top 3 competitors, 1 news line\". Never task details.",
    "- CONTEXT and PICTURES clarify short answers. Quote the user's choice, never the bot's suggestion.",
    `- kind: "decision", "tweak", "goal" or "fact". One decision per thing.`,
    `- decision: key is the thing decided, never the option, in 2-6 chat words, copied exactly if CURRENT PICKS has it. fact is the pick, ${DECISION_MAX} characters max, with its letter or number, like "C - Reddit cards"; over: the options it beat; picture, over_pictures: copy paths from PICTURES, a continued <prior> or CURRENT PICKS.`,
    "- \"actually c\" moving a CURRENT PICKS pick to an option it beat is a new decision, same key, even with tweaks after it.",
    "- tweak: a change the user asked for on a pick, like \"make the header smaller\"; key: that pick's key. Never a new pick.",
    "- Never record passwords, PINs, codes, keys, tokens, account numbers or one-time codes.",
    "- fact: one short plain line about the user, like \"38 years old\" or \"Can't read Korean\".",
    `- quote: in every entry, the user's exact words that state the fact, verbatim from a user line, never from CONTEXT, ${QUOTE_MAX} characters max.`,
    "- Copy the decision's message_id from <source>. Use <prior> and its question_id only for a continued question.",
    "- replaces: only when the fact makes a CURRENT NOTES line untrue or outdated, that whole line copied exactly. Otherwise leave it out.",
    "",
    "Reply with a JSON array of facts, decisions and tweaks, or [] when nothing qualifies.",
    "",
    "CURRENT NOTES:",
    "<notes>",
    notes.trim() || "(empty)",
    "</notes>",
    "",
    ...(older.length ? ["OLDER NOTES the user may just have changed. When a fact makes one of them untrue, replaces is that whole line; they are for nothing else:", "<notes>", ...older, "</notes>", ""] : []),
    "CURRENT PICKS:",
    "<picks>",
    picks.trim() || "(none)",
    "</picks>",
    "",
    "USER LINES:",
    "<user_lines>",
    lines.map(promptLine).join("\n\n"),
    "</user_lines>",
  ].join("\n");
}

export const OUTDATED_HEAD = "For each pair, can the old note still be true of this user once the new words are?";

/** The note-taker may name a line that still counts, so each pair is asked on its own before the old one leaves. */
export function outdatedPrompt(pairs: Array<[old: string, now: string]>): string {
  return [
    OUTDATED_HEAD,
    "",
    "Rules:",
    "- OLD answers one question about the user's life: who does it, where, which one, when, how much, how they like it.",
    '- "no" only when NEW answers that same question differently, also in other words or another language: a new home, a job one person took over from another, something they now do on another day, a price or amount that moved, another drink in the morning, a taste or rule that turned around.',
    '- "yes" when NEW adds a detail or an exception to OLD, or is about another person, thing, day, place or occasion, or when you are not sure.',
    "- First name whose and what each one is about. Words that name nobody are the user's own: a partner's car is not the user's car, a parent's home not the user's home, one meeting or event not another.",
    '- Reply with one JSON object and nothing else, like {"1":{"old":"a parent\'s home","new":"the user\'s home","both":"yes"},"2":{"old":"the user\'s morning drink","new":"the user\'s morning drink","both":"no"},"3":{"old":"who walks the dog","new":"who walks the dog","both":"no"}}.',
    "",
    ...pairs.map(([old, now], at) => `${at + 1}. OLD: ${old}\n   NEW: ${now}`),
  ].join("\n");
}

/** The pairs, by place, that got a clear no. */
function outdatedPairs(output: string): Set<number> {
  try {
    const answers = z.record(z.string(), z.object({ both: z.string() })).parse(JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1)));
    return new Set(Object.keys(answers).filter((at) => answers[at]!.both.trim().toLowerCase() === "no").map((at) => Number(at) - 1));
  } catch {
    return new Set();
  }
}

const stated = z.string().nullish().catch(null);
/** One entry of the reply: its statement under any of the names note-takers give it, else the quote itself; null when it states nothing. */
const entrySchema = factSchema
  .extend({ fact: stated, text: stated, value: stated, pick: stated, goal: stated, change: stated, quote: stated })
  .transform(({ text, value, pick, goal, change, ...entry }): Fact | null => {
    const given = [entry.fact, text, value, pick, goal, change, entry.quote].find((part) => part?.trim());
    if (!given) return null;
    // a bare value reads only with the thing it is the value of
    const fact = !entry.kind || entry.kind === "fact" ? namedFact(entry.key, given) : given;
    return { ...entry, fact, quote: entry.quote ?? "" };
  });

/** The reply's entries, without those that cannot be read; null when it holds no list, or only such entries. */
export function parseFacts(output: string, rejected?: unknown[]): Fact[] | null {
  const start = output.indexOf("[");
  const end = output.lastIndexOf("]");
  // a list inside an object is not the reply's fact list
  if (start < 0 || end < start || output.slice(0, start).includes("{")) return null;
  try {
    const entries = z.array(z.unknown()).parse(JSON.parse(output.slice(start, end + 1)));
    const facts = entries.flatMap((entry) => {
      const fact = entrySchema.safeParse(entry).data;
      if (!fact && !z.object({ kind: z.string() }).strict().safeParse(entry).success) rejected?.push(entry);
      return fact ?? [];
    });
    return entries.length && !facts.length ? null : facts;
  } catch {
    return null;
  }
}

export { secretLike };

// The last VALUE_PATTERN also matches paths, links, model ids, uuids and shas: words of one case or digits, not a key.
// The part alternatives must not overlap ([A-Z][a-z]+, not [A-Z]?[a-z]+): overlap backtracks exponentially on a long run.
const PLAIN_RUN = /^[/_-]*(?:[a-z0-9]+|[A-Z][a-z]+|[A-Z]+)(?:[/_-]+(?:[a-z0-9]+|[A-Z][a-z]+|[A-Z]+))*[/_-]*$/;
const KEY_WORD_BEFORE = /(?:\b(?:keys?|tokens?|secrets?|passwords?|passcodes?|credentials?)|키|토큰|비밀\s*번호|비번|암호)\W{0,3}$/i;

// A sha or uuid is plain; the same lowercase shape is a key after a key word, behind a short prefix (key-, dop_v1_), when not hex, or alone.
function plainValue(value: string, before: string, all: string): boolean {
  if (!PLAIN_RUN.test(value) || KEY_WORD_BEFORE.test(before)) return false;
  const parts = value.split(/[/_-]+/).filter(Boolean);
  const last = parts.at(-1) ?? "";
  if (!/^(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{20,}$/.test(last)) return true;
  const prefixed = parts.length > 1 && parts.length <= 3 && parts.slice(0, -1).every((part) => part.length <= 6);
  return /^[0-9a-f]+$/.test(last) && !prefixed && all.trim() !== value;
}

/** The key values secretLike flags, masked in place; words like "password" or "tokens" and plain names stay, so a goal keeps its sense. */
export function maskSecretValues(text: string): string {
  return VALUE_PATTERNS.reduce((out, pattern, i) => out.replace(new RegExp(pattern.source, "g"), (value: string, at: number, all: string) =>
    i === VALUE_PATTERNS.length - 1 && plainValue(value, all.slice(Math.max(0, at - 40), at), all) ? value : `«redacted ${value.length} chars»`), redactRoomMemory(text));
}

const valueWord = (word: string) => word.length >= 6 && /\p{L}/u.test(word) &&
  (/\d/.test(word) || /\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+){2,}/u.test(word) || (/\p{L}[!@#$%^&*=~|<>{}]+\p{L}/u.test(word) && !/:\/\/|^\W*[\w.+-]+@[\w-]+\.[\w.-]+\W*$/.test(word)));
// Tr0ub4dor&3xQ, Tr@ub!dor&xQ, Blue-Horse-Staple, card or account digits, or a value spelled out letter by letter
export const holdsValue = (paragraph: string) => paragraph.split(/\s+/).some(valueWord) || /\d(?:[ -]?\d){9,}/.test(paragraph) || /(?<!\S)(?:\S[ \t]+){5,}\S(?!\S)/u.test(paragraph);
// LLM token talk, only after a plain word or sentence punctuation: "the hf token" and "(github) token" name a credential
const TOKEN_TALK = [
  /(?<=(?:^|\n|\(|[,;.!?][ \t]|\b(?:the|my|our|your|their|its|this|that|these|those|a|an|of|per|in|on|at|for|and|or|but|so|to|with|by|from|about|watch|check|track|cut|lower|reduce|total|daily|weekly|monthly|high|higher|low|big|huge|llm|model|prompt|output|input|claude|gpt|opus|sonnet|haiku|ai|is|was|are|were)\b)[ \t]*)\btokens?\s+(?:costs?|usage|counts?(?!\s+down)|budgets?|limits?|spend(?:ing)?|bills?|totals?|intensive|heavy)\b/gi,
  /(?<![\d.,])\b\d[\d.,]*[ \t]?(?:[kmb]|million|billion|thousand)\s+tokens?\b/gi,
];
// login, lock and key-name words; the nightly cleaner (memory-clean.ts) skips a note holding one
export const LABEL_WORDS = /\b(?:pw|pwd|pass|passphrase|passkey|p\/w|log[- ]?in|sign[- ]?in|user ?name|admin|wi-?fi|router|modem|nas|door|gate|lock|unlock|safe|vault|alarm|garage|locker|combo|ssh|ftp|sftp)\b|\b(?:license|product|encryption|recovery|backup|secret|access|security|auth)\s+(?:keys?|codes?|phrase|answer|word)\b|\b[A-Z][A-Z0-9]*_(?:PASS|PWD|KEY|SECRET|TOKEN)\w*|로그인|아이디|와이파이|공유기|도어락|현관|금고|비밀/i;
// token talk clears a message base drops only when no login word, value handed over on its line or bare code sits in it
const VALUE_HINT = new RegExp(`${LABEL_WORDS.source}|\\b(?:below|next line|last line|coming|incoming|here(?:'s| is| are))\\b|:[ \\t]*\\S|(?<![\\w#$.,:/-])(?<!\\bPR )\\d{4,9}(?![\\w%.,:/-])`, "i");

export function secretValue(text: string): boolean {
  const plain = text
    .replace(/\b(?:(?:under|fewer than|up to|at most)\s+\d+|fewer|more|\d+)\s+tokens?\b/gi, "")
    .replace(/\bpin\s+(?:it|this|that|the\s+\w+)\s+(?:to|at|on)\b/gi, "")
    .replace(/\bsecret\s+(?:menu|theme|level|door|room)\b/gi, "");
  if (!secretLike(plain)) return false;
  const rest = TOKEN_TALK.reduce((left, talk) => left.replace(talk, ""), plain);
  return rest === plain || secretLike(rest) || VALUE_HINT.test(text) || holdsValue(text);
}

const STOP_WORDS = new Set(["the", "and", "but", "for", "with", "are", "was", "that", "this", "you", "your", "can", "can't", "cant", "don't", "dont", "just", "have", "has", "not", "i'm", "it's", "its", "really"]);

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
const sameLine = (line: string, target: string) => line.replace(/\r$/, "") === target;
const factLine = (fact: string) => fact.replace(/^[-*]\s+/, "").replace(/\s+/g, " ").trim();
const namedFact = (key: string | null | undefined, fact: string) => {
  const label = key?.replace(/\s+/g, " ").trim();
  if (!label) return fact;
  const needed = contentWords(label);
  const held = contentWords(fact);
  return squash(fact).includes(squash(label)) || (needed.length > 0 && needed.every((word) => held.some((other) => sameStem(word, other)))) ? fact : `${label}: ${fact.trim()}`;
};

/** A line right under a note is part of it, and so is a deeper one past blank lines. */
function hasChildren(lines: string[], row: string, at = lines.findIndex((line) => sameLine(line, row))) {
  let next = at + 1;
  if (lines[next]?.trim() && !/^\s*(?:[-*+]|\d{1,9}[.)]|#{1,6})\s/.test(lines[next]!)) return true;
  while (lines[next]?.trim() === "") next++;
  const below = lines[next] ?? "";
  return below.length - below.trimStart().length > row.length - row.trimStart().length;
}

/** A line only the note-taker wrote, found exactly once and not spoken for. */
function replaceable(target: string | null | undefined, lines: string[], spoken: ReadonlySet<unknown>): target is string {
  if (!target || spoken.has(target)) return false;
  return /\(noted \d{4}-\d{2}-\d{2}\)$/.test(target) && lines.filter((line) => sameLine(line, target)).length === 1;
}

const OVERFLOW_POINTER = `memory/${OVERFLOW_FILE}: Auto Notes saved while this file was full; read it when a fact seems missing`;
const TARGET_CHANGED = "target-changed";
const HEADING = /^#{1,6}\s/;
const NOTED = /^\s*[-*+]\s+(.*?)\s*\(noted (\d{4}-\d{2}-\d{2})\)\s*$/;
/** The bullets outside code, comments and folded blocks, oldest first, the days they were noted, and what closes a block left open at the end. */
function liveRows(text: string): { rows: string[]; dates: string[]; close: string } {
  const rows: string[] = [];
  const dates: string[] = [];
  let block: { close: string; end: RegExp } | undefined;
  for (const row of text.split("\n")) {
    if (block) {
      if (block.end.test(row)) block = undefined;
      continue;
    }
    // an info string with a backtick is inline code, not a fence
    const marks = /^ {0,3}(`{3,}(?!.*`)|~{3,})/.exec(row)?.[1];
    if (marks) {
      block = { close: marks, end: new RegExp(`^ {0,3}${marks[0]}{${marks.length},}\\s*$`) };
      continue;
    }
    const opener = /^ {0,3}(?:<!--|<(pre|details)\b[^>]*>)/i.exec(row);
    if (opener) {
      const close = opener[1] ? `</${opener[1]}>` : "-->";
      const end = new RegExp(close, "i");
      if (!end.test(row.slice(opener[0].length))) block = { close, end };
      continue;
    }
    const bullet = /^ {0,3}[-*+][ \t]+([^\r\n]+)/.exec(row)?.[1];
    if (!bullet) continue;
    const noted = NOTED.exec(row);
    rows.push(noted?.[1] ?? bullet.trim());
    dates.push(noted?.[2] ?? "");
  }
  return { rows, dates, close: block ? `${block.close}\n` : "" };
}

/** Match an explicit key anywhere; unstructured prose, or more than the timeline holds, needs an Auto Notes stamp. */
function legacyLine(key: string, lines: string[], taken: Set<string>): string | undefined {
  const asked = pickKey(key);
  if (!asked) return undefined;
  const noted = lines.map((line) => line.replace(/\r$/, "")).filter((line) => /^\s*[-*+]\s+/.test(line) && !lessonNote(line) && !taken.has(line));
  const subject = (line: string) => NOTED.exec(line)?.[1] ?? line.replace(/^\s*[-*+]\s+/, "");
  for (const opens of [(line: string) => /^[^:]+:/.test(subject(line)) && (NOTED.test(line) || subject(line).length <= PICKED_MAX) && pickKey(subject(line).slice(0, subject(line).indexOf(":"))) === asked, (line: string) => NOTED.test(line) && `${pickKey(subject(line))} `.startsWith(`${asked} `)]) {
    const found = noted.filter(opens);
    if (found.length) return found.length === 1 && lines.filter((line) => sameLine(line, found[0]!)).length === 1 ? found[0] : undefined;
  }
  return undefined;
}

/** The `## Decisions` section as [heading index, end index), or null. */
export function decisionSpan(lines: string[]): [number, number] | null {
  const start = lines.findIndex((line) => /^##\s+decisions\b/i.test(line));
  if (start < 0) return null;
  const next = lines.findIndex((line, index) => index > start && HEADING.test(line));
  return [start, next < 0 ? lines.length : next];
}

const contentWords = (text: string) =>
  words(text).filter((word) => (word.length >= 3 || /\d/.test(word) || /\P{ASCII}/u.test(word)) && !STOP_WORDS.has(word));
const sameStem = (a: string, b: string) => a.startsWith(b.slice(0, 4)) || b.startsWith(a.slice(0, 4));

const subjectWords = (text: string) => contentWords(text.replace(/^(?:(?:never|always|please|do not|don't)\s+)*(?:publish|send|share|print|delete|use|keep|show|save|post)\s+/i, ""))
  .filter((word) => !NEGATIVE.test(word) && !/^(?:\d+|now|always|every|them|please|before|after|from|only)$/.test(word))
  .map(choiceWord);

function sameSubject(row: string, said: string, spoken = new Set(subjectWords(said)), old = NOTED.exec(row)?.[1], known = subjectWords(old ?? "")): boolean {
  if (!old) return false;
  if (/^(?:home city:|lives? in\b)/i.test(old) && /\b(?:live in|moved to|home city:)\s/i.test(said)) return true;
  if (/^(?:turns? \d+|\d+ years old)\b/i.test(old) && /\b(?:i['’]m|i am|turned) \d+(?: now| years old)?[.!]?$/i.test(said)) return true;
  if (/^(?:never|do not|don't)\b/i.test(old)) return known.length > 0 && known.every((word) => spoken.has(word));
  return known.some((word) => spoken.has(word));
}

/** Up to 4 noted rows that do not load and could be what the user just changed, the one sharing the rarest words first. */
function olderNotes(notes: string, loaded: string, said: string[]): string[] {
  const there = new Set(loaded.split("\n").map((line) => line.trim()));
  const heard = said.map((text) => [text, new Set(subjectWords(text))] as const);
  const spoken = new Set(heard.flatMap(([, found]) => [...found]));
  // a cheap look first: sameSubject on every line of a long file would hold the server up
  const near = new RegExp([...[...spoken].map((word) => word.replace(/y$/, "(?:y|ie)")), "^\\W*(?:home city:|lives? in\\b|turns? \\d|\\d+ years)"].join("|"), "iu");
  const rows = [...new Set(notes.split("\n").filter((line) => near.test(line)).map((line) => line.trimEnd()))].flatMap((row) => {
    const old = there.has(row.trim()) ? undefined : NOTED.exec(row)?.[1];
    const known = old ? subjectWords(old) : [];
    const special = old && /^(?:home city:|lives? in\b|turns? \d+|\d+ years old\b|(?:never|do not|don't)\b)/i.test(old);
    return old && (special ? heard.some(([text, found]) => sameSubject(row, text, found, old, known)) : known.some((word) => spoken.has(word))) ? [{ row, known }] : [];
  });
  const shared = rows.map(({ known }) => [...new Set(known)].filter((word) => spoken.has(word)));
  const held = new Map<string, number>();
  for (const word of shared.flat()) held.set(word, (held.get(word) ?? 0) + 1);
  // a home or an age is the same subject with no word shared
  const score = shared.map((found) => (found.length ? found.reduce((sum, word) => sum + 1 / held.get(word)!, 0) : 1));
  let room = OLDER_BYTES;
  return rows.map(({ row }, at) => ({ row, at })).sort((a, b) => score[b.at]! - score[a.at]! || b.at - a.at)
    .filter(({ row }) => Buffer.byteLength(row) <= room && (room -= Buffer.byteLength(row) + 1, true)).slice(0, 4).map(({ row }) => row);
}

const LITERALS = [
  /\b(?:[a-z][\w+.-]*:\/\/|www\.)\S+/gi,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  /\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\/\S*/gi,
  /\b[a-z]:[\\/]\S*|\\\\\S+|(?:^|\s)(?:~|\.{1,2})?\/[\w.-]+(?:\/\S*)?/gi,
  /\b[\w.-]+(?:[\\/][\w.-]+)+\.[a-z0-9]{1,5}\b/gi,
  /`[^`]+`/g,
];

/** A decision whose words come from the user's lines or the bot text and pictures before the quoted one, and whose URLs, paths and commands only from the user. */
function grounded(line: string, said: string, sources: UserLine[], picked = line): boolean {
  const own = sources.filter(({ text }) => squash(text).includes(squash(said)));
  const label = LABELED.exec(picked.trim())?.[1]?.toLowerCase();
  // a switch by letter ("actually c") is grounded in any bot list in these lines that names that letter
  const lists = label ? sources.filter(({ context, pictures }) => new RegExp(`(?:^|\\s)${label}\\s*[-.):]\\s`, "i").test(context ?? "") || pictures?.some(({ caption }) => caption !== undefined && sameOption(caption, picked))) : [];
  const typed = squash(sources.map(({ text }) => text).join("\n"));
  if (LITERALS.some((pattern) => (line.match(pattern) ?? []).some((literal) => !typed.includes(squash(literal.replace(/[,.;:)]+$/, "")))))) return false;
  // the user may name the options in one line and pick in the next; other bot text grounds only the line it precedes
  const known = contentWords([...sources.map(({ text }) => text), ...[...own, ...lists].flatMap(({ context, pictures }) => [context ?? "", ...(pictures ?? []).map(({ caption }) => caption ?? "")])].join("\n"));
  const needed = contentWords(line);
  const hits = needed.filter((word) => known.some((source) => sameStem(word, source))).length;
  return hits > 0 && hits * 2 >= needed.length;
}

const ASKED = /\?|(?:^|\s)(?:[1-9]|[a-h])[.):]\s|\boption\s+[a-h1-9]\b/i;
const LABEL = /^(?:option\s+)?([a-z]|\d{1,2})\b/i;
const CLAUSE = /[,;.!?]+|\s(?:and|but|or)\s|\s-\s/g;
const NEGATED = /(?:^|\s)(?:not|no|nope|nah|don't|dont|never|without|hate|dislike|except|skip|instead of|rather than|other than)(?:\s|$)/;
const ASKING = /^(?:what|which|how|why|should|shall|would|could|can|is|are|does|did|will|maybe)$/;
const CHOOSING = /(?:^|\s)(?:yes|yeah|yep|yup|sure|definitely|absolutely|agreed|perfect|sounds good|do it|go ahead|go with it|that one|this one|first|second|third|fourth|fifth|last|1st|2nd|3rd|4th|5th|네|넵|응|좋아|좋아요|그래|그래요)(?:\s|$)/;

// "A로 가자", "2번으로": the option's letter apart from what Korean joins to it, unless the words turn it down
const KO_LABEL = /(?<![\p{L}\p{N}])([a-h1-9])(?=(?:번|안)?(?:으?로|요|이요)?(?:\s|$|[,.!])(?!.*(?:말|마(?!\p{L})|아니|빼|싫|별로|\?)))/gu;
// Korean turns an option down after naming it: "2번은 별로야"
const KO_REFUSED = /말고|아니|빼|싫|별로/;

/** The quote is in the text, a short one as whole words, so "c" never matches inside "cards". */
export function quotes(text: string, said: string): boolean {
  const target = squash(said);
  if (target.length >= 4) return squash(text).includes(target);
  const spoken = words(target).join(" ");
  return Boolean(spoken) && ` ${words(text).join(" ")} `.includes(` ${spoken} `);
}

/** The quote with the rest of its clause around it, the marks between clauses kept, so "not" or "?" next to a quoted "tiles" still counts. */
function clauseOf(text: string, said: string): string {
  const line = squash(text);
  const target = squash(said);
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...line.matchAll(new RegExp(`(?<![\\p{L}\\p{N}'])${escaped}(?![\\p{L}\\p{N}'])`, "gu"))];
  const at = matches.at(-1)?.index ?? -1;
  if (at < 0) return target;
  const marks = [...line.matchAll(CLAUSE)];
  const start = marks.filter((mark) => mark.index! + mark[0].length <= at).at(-1)?.index ?? 0;
  const end = marks.find((mark) => mark.index! >= at + target.length);
  return line.slice(start, end ? end.index! + end[0].length : line.length);
}

/** Its clauses in order, each asked when it ends on "?", sits beside "or" or opens like a question. */
function clauses(text: string): Array<{ words: string[]; asked: boolean }> {
  const parts = text.split(new RegExp(`(${CLAUSE.source})`));
  const out: Array<{ words: string[]; asked: boolean }> = [];
  for (let i = 0; i < parts.length; i += 2) {
    const said = words(parts[i]!);
    const [before = "", after = ""] = [parts[i - 1], parts[i + 1]];
    if (said.length) out.push({ words: said, asked: after.includes("?") || /^\s*or\s*$/.test(before) || /^\s*or\s*$/.test(after) || ASKING.test(said[0]!) });
  }
  return out;
}

/** The user's words name the pick or its label in a clause that neither asks nor turns it down, or say yes or "the second one" to a question the bot asked; "ok thanks", "no thanks" or "not b" never pick. */
function userChose(picked: string, said: string, own: UserLine[]): boolean {
  const label = LABEL.exec(picked.trim())?.[1]?.toLowerCase();
  const stems = contentWords(picked);
  return (own.length ? own : [{ text: said }]).some(({ text, context, options: card }) => {
    const spoken = clauseOf(text, said).replace(KO_LABEL, "$1 ");
    const long = words(spoken).length > SHORT_ANSWER;
    const parts = clauses(spoken);
    const ordinal = /\b(?:the\s+)?(first|second|third|fourth|fifth|last|1st|2nd|3rd|4th|5th)(?:\s+(?:one|option|choice))?\b/.exec(spoken)?.[1];
    const explicit = parts.some(({ words: clause }) => Boolean(label && clause.includes(label)) || stems.length > 0 && stems.every((stem) => clause.some((word) => sameStem(stem, word))));
    if (ordinal && !explicit) {
      if (parts.some(({ words: clause, asked }) => asked || NEGATED.test(clause.join(" ")))) return false;
      const options = labeledOptions(context);
      // the context runs a card's unlettered options together
      if (!options.length && card?.length) options.push(...card);
      if (!options.length && context?.includes(" or ")) options.push(...context.split(/[.!?]/).filter(Boolean).at(-1)!.split(/,?\s+or\s+/));
      const index = ordinal === "last" ? options.length - 1 : ["first", "second", "third", "fourth", "fifth"].indexOf(ordinal) >= 0 ? ["first", "second", "third", "fourth", "fifth"].indexOf(ordinal) : Number(ordinal[0]) - 1;
      const option = options[index];
      if (!option) return false;
      if (LABELED.test(option)) return sameOption(picked, option);
      const chosen = contentWords(option);
      const other = options.filter((_, at) => at !== index).flatMap(contentWords);
      const distinctive = stems.filter((stem) => chosen.some((word) => sameStem(stem, word)) && !other.some((word) => sameStem(stem, word)));
      return distinctive.length > 0 && !stems.some((stem) => other.some((word) => sameStem(stem, word)) && !chosen.some((word) => sameStem(stem, word)));
    }
    const named = parts.flatMap(({ words: clause, asked }, index) => {
      let at = clause.findIndex((word) => contentWords(word).length > 0 && stems.some((stem) => sameStem(stem, word)));
      // a label counts in a short answer, or in a short opening clause of a longer line: "a" or "i" only as its last word
      const opening = parts.slice(0, index).every(({ words: prior, asked: question }) => !question && !NEGATED.test(prior.join(" ")) && !prior.some((word) => /^[a-h]$/.test(word)));
      const explicit = /\b(?:choose|pick|use|prefer|want|with)\s+(?:option\s+)?[a-h1-9]\b/.test(clause.join(" "));
      if (at < 0 && label && (!long || explicit || (opening && clause.length <= SHORT_ANSWER))) at = long && !explicit && (label === "a" || label === "i") ? (clause.at(-1) === label ? clause.length - 1 : -1) : clause.indexOf(label);
      return at < 0 ? [] : [!asked && !NEGATED.test(clause.slice(0, at).join(" ")) && !KO_REFUSED.test(clause.slice(at, at + 3).join(" "))];
    });
    // The last mention can withdraw an earlier choice in the same line.
    if (named.length) return named.at(-1)!;
    const plain = parts.every(({ words: clause, asked }) => !asked && !NEGATED.test(clause.join(" ")));
    return !long && plain && CHOOSING.test(words(spoken).join(" ")) && Boolean(context && ASKED.test(context));
  });
}

// what stands where someone else's words were, so no quote and no whole sentence reads across them
const CUT = "\uFFFC";
const QUOTATION = /"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|(?<![\p{L}\p{N}])[‘'](?:[^'’\n]|(?<=\p{L})['’](?=\p{L}))*[’'](?![\p{L}\p{N}])/gu;
const LETTER = String.raw`(?:e-?mail|mail|message|letter|comment|review|article|web ?page|memo)`;
const READ_THIS = String.raw`\b(?:review|read|summari[sz]e|translate|reply to|got|received|here(?:'s| is))\b[^.!?\n]{0,30}\b${LETTER}\b[^.!?\n:]{0,40}`;
const KO_LETTER = String.raw`(?:이|온|받은|보낸)\s*(?:이?메일|문자|메시지|글|기사|페이지|댓글)[^.!?\n:]{0,20}`;
/** A quotation is someone else's when the words before it say who said it or where it stands, unless that is the user. */
const REPORTED = new RegExp(String.raw`\b(?:said|says|wrote|writes|replied|told|texted|posted|claims|claimed|reads)\b[^.!?\n]{0,40}$|(?:${READ_THIS}|\b${LETTER}\s+(?:from|by)\b[^.!?\n:]{0,40}|${KO_LETTER}):\s*$`, "i");
const REPORTED_KO = /^\s*(?:이?라고|이?라는|이?라며)\s*(?:\S+\s+)?(?:했|하더|하던|하셨|하시|말했|썼|적|쓰여|써\s*있|왔|보냈|답했|올렸|그랬|그러)/;
const REPORTS_SELF = /\b(?:i|we)(?:'ve|'d)?\s+(?:(?:just|already|always|also)\s+)?(?:said|wrote|replied|told|texted|posted|claimed)\b[^.!?\n]*$|\bmy\s+(?:own\s+)?(?:draft|note|message|e-?mail|mail|post|comment|letter)\b[^.!?\n]*$|(?:^|\s)(?:내가|제가|나는|난|저는)\s[^.!?\n]*$/i;
const DISOWNED = /^[.,!]?\s*(?:but\s+)?(?:i\s+(?:disagree|don'?t|do not|never said)|(?:is|was|that'?s)\s+(?:wrong|not)\b|(?:에|은|는)?\s*(?:동의\s*(?:안|못|하지)|반대))/i;
const FORWARDED = new RegExp(String.raw`(?:^|\n)[ \t]*(?:from|보낸\s*사람|발신자?)[ \t]*:[^\n]*\n[\s\S]*$|(?<=(?:${READ_THIS}|${KO_LETTER}):[ \t]*\n)[\s\S]+$`, "i");

/** The user's own words in a line: no quoted chat, block quote, forwarded mail or page, nor a quotation of someone else. */
function ownText({ text, context, options }: UserLine): string {
  const heard = context && !ASKED.test(context) && !options?.length ? squash(context) : "";
  const own = text.replace(QUOTE_LABEL, CUT).replace(/^[^\S\n]*>.*$/gm, CUT).replace(FORWARDED, `\n${CUT}`);
  return own.replace(QUOTATION, (quotation, at: number) => {
    const inner = quotation.slice(1, -1).trim();
    // one quoted word is a name or a term, never a statement
    if (!/\s/.test(inner)) return quotation;
    const [before, after] = [own.slice(Math.max(0, at - 200), at), own.slice(at + quotation.length)];
    if (REPORTS_SELF.test(before)) return quotation;
    return REPORTED.test(before) || REPORTED_KO.test(after) || DISOWNED.test(after) || (words(inner).length > 2 && heard.includes(squash(inner))) ? CUT : quotation;
  });
}

const sentencesOf = (text: string) => text.split(/\n+|(?<=[.!?。])\s+/).map((part) => part.trim()).filter(Boolean);
/** The whole sentences a quote stands in, word for word; empty when they hold someone else's words. */
function wholeSentence(text: string, said: string): string {
  const parts = sentencesOf(text);
  for (let size = 1; size <= parts.length; size += 1) {
    for (let at = parts.length - size; at >= 0; at -= 1) {
      const whole = parts.slice(at, at + size).join(" ");
      if (quotes(whole, said)) return whole.includes(CUT) ? "" : factLine(whole);
    }
  }
  return "";
}

// said and taken back in one message, or never meant
const TAKEN_BACK = /\b(?:never ?mind|scrap (?:that|this|it)|forget (?:that|this|it|what i)|ignore (?:that|this|it)|cancel (?:that|this|it)|(?:don'?t|do not) do (?:that|this|it)|take (?:that|it) back|chang(?:ed|ing) my mind|on second thought|(?:actually|wait),? no|no,? wait|disagree|kidding|joking|as a joke|jk|not serious(?:ly)?)\b|(?<!\p{L})(?:아니다|취소(?:해|할게|하자|야|요)?|농담(?:이야|이에요|이었어|임)?|장난(?:이야|이었어)?|없던\s*(?:일|걸로)\S*|무시해\S*|잊어\s*(?:줘|버려)?|됐어|동의\s*(?:안|못|하지)\S*)(?!\p{L})/iu;
const WITHDRAWN = new RegExp(`(?<!\\bnot )(?:${TAKEN_BACK.source})(?=\\s*(?:please|any ?more|after all|at all|now)?\\s*(?:[.,!?。;]|and\\b|$))`, "iu");
// "no wait, ..." and "not A but B" turn down something else than what comes after
const CORRECTS = /^(?:(?:no|nope|nah)(?:\s*[,.!]|(?=\s+(?:wait|actually|i|i'm|my)\b))\s*|(?:wait|actually|아니\S*)[\s,.!]+)+/;
const SUPPOSED = /\b(?:what if|suppose|imagine|hypothetically|wondering)\b|만약|만일|면\s*(?:어떨|어때|어떻)/i;
const CONDITION = /\b(?:if|unless|whether)\b|[다라으하되]면(?!\p{L})/iu;
const NEGATIVE = /\b(?:not|no|never|none|nothing|nowhere|without|except|avoid|stop|skip|quit|instead|rather|hates?|dislikes?|cannot|dont|cant|wont|doesnt|isnt)\b|n['’]t\b|(?<!\p{L})(?:안|못)(?!\p{L})|절대|않|말고|지\s*(?:마|말)|말아|말\s*것|아니|없|금지|제외|싫|빼/iu;
const DISTASTE = /\b(?:hates?|dislikes?)\b|싫/giu;
/** A rule, a limit or a no: it leaves only for its own subject. */
const binds = (text: string) => [RULE, NEGATIVE, /\b(?:only|must|rules?|limits?|max(?:imum)?|at most|no more than)\b|\bask (?:\w+ )?(?:before|first)\b|규칙|한도|제한|미만|반드시|꼭|무조건|먼저|기 전|이내|이하|최대|로만|(?<!\p{L})[안못](?:[먹하해함했쓰써씀되돼됨]|마[시셔심])/iu].some((words) => words.test(text.replace(DISTASTE, "")));

function negativeInstruction(whole: string, said: string): boolean {
  const sentence = squash(whole);
  const quote = squash(said);
  // A list shares its "never" or final "금지". A new subject starts a separate statement.
  const parts = sentence.split(/(?:[,;]|\b(?:and|but)\b)\s*(?=(?:i|we|you|they|he|she|it|\w+n['’]t)\b)/);
  const scope = parts.findLast((part) => part.includes(quote)) ?? sentence;
  const at = scope.lastIndexOf(quote);
  const statement = at < 0 ? scope : scope.slice(0, at).replace(/^.*(?:말고|\bnot\b.*\bbut)\s+/, "") + scope.slice(at);
  return NEGATIVE.test(statement.replace(CORRECTS, "").replace(/,\s*no longer (?:in|at)\b.*$/, ""));
}

/** What the message says after a quote takes it back. */
function withdrawn(text: string, said: string): boolean {
  const message = squash(text);
  const at = message.lastIndexOf(squash(said));
  return at >= 0 && WITHDRAWN.test([...sentencesOf(said).slice(1), message.slice(at + squash(said).length)].join(" "));
}

/** A direction in the user's own words, with nothing to choose from: not a question, turned down, a short answer to one, nor the bot's words behind an "ok thanks". */
function setsRule(line: string, said: string, { text, context }: UserLine): boolean {
  const clause = clauseOf(text, said);
  const at = clause.lastIndexOf(squash(said));
  // "... do u get what i mean?" after the direction asks about it, not for it
  const asked = clause.includes("?") && !/^\s(?:do|did|does|can|could|will|would)\s+(?:you|u)\s/.test(clause.slice(at + squash(said).length));
  if (asked || NEGATED.test(clause.slice(0, at)) || TAKEN_BACK.test(text) || SUPPOSED.test(clause)) return false;
  const short = words(said).length <= SHORT_ANSWER;
  // a note in another language than the words cannot be compared with them
  const translated = !short && /\P{ASCII}/u.test(said) && !/\p{L}/u.test(line.replace(/[a-z]/gi, ""));
  return !(short && ASKED.test(context ?? "")) && (translated || grounded(line, said, [{ text: said }]));
}

/** The user's words behind an entry that quotes none: the one sentence of the message it names that says it plainly, with every number it gives and most of its words; a choice may lean on the bot's options. */
function ownWords(sources: UserLine[], id: string | null | undefined, stated: string, choice: boolean): string {
  const source = id ? sources.find((other) => other.id === id && !other.cardOnly) : undefined;
  if (!source || TAKEN_BACK.test(source.text)) return "";
  const offered = choice && (source.options?.length || ASKED.test(source.context ?? ""));
  const held = (part: string) => contentWords(stated).filter((word) => contentWords(part).some((other) => sameStem(word, other))).length;
  const numbers = (part: string): string[] => part.match(/\d+/g) ?? [];
  const plainly = sentencesOf(source.text).filter((part) => part.length <= QUOTE_MAX && !part.includes(CUT) && !/\?|(?:까|까요|나요|냐)[.\s]*$/.test(part) && !ASKING.test(words(part)[0] ?? "")
    && !SUPPOSED.test(part) && !CONDITION.test(part) && numbers(stated).every((number) => numbers(part).includes(number)) && (offered || held(part) * 3 >= contentWords(stated).length * 2) && grounded(stated, part, [{ text: part }]));
  return plainly.sort((a, b) => held(b) - held(a))[0] ?? "";
}

/** An option the pick beat, grounded like a decision; a bare label like "B" only from the text around the pick. */
function optionNamed(option: string, said: string, sources: UserLine[], own: UserLine[]): boolean {
  if (contentWords(option).length) return grounded(option, said, sources);
  const label = words(option).join(" ");
  return Boolean(label) && own.some(({ text, context }) => ` ${words(`${context ?? ""} ${text}`).join(" ")} `.includes(` ${label} `));
}

const listOf = (value: string | string[] | null | undefined) =>
  (Array.isArray(value) ? value : value ? [value] : []).map((item) => item.replace(/\s+/g, " ").trim()).filter(Boolean);

/** The user's short answer a bot line restates, like "actually c" before "C it is": it ends on the letter of the option it switches to, and names no other. */
function confirmed(sources: UserLine[], said: string, picked: string, before: PickEntry): string | undefined {
  const at = sources.findIndex(({ context }) => context !== undefined && quotes(context, said));
  const answer = at > 0 ? sources[at - 1]!.text.trim() : "";
  const typed = words(answer);
  const label = (option: string) => LABELED.exec(option.trim())?.[1]?.toLowerCase();
  const labels = new Set([before.picked, ...before.over].map(label));
  const option = before.over.find((other) => label(other) === typed.at(-1));
  if (!option || answer.endsWith("?") || typed.length > SHORT_ANSWER || typed.filter((word) => labels.has(word)).length !== 1) return undefined;
  return sameOption(option, picked) ? answer : undefined;
}

/** Facts that quote one non-sensitive user paragraph verbatim, carry no secret, and are not already noted. Decisions first, each picked in the user's own words; a tweak only on a current pick. A fact on a decision's quote yields to it. */
export function acceptFacts(facts: Fact[], userText: string | UserLine[], notes: string, archived = "", dropped: string[] = []): Note[] {
  return acceptQuoted(facts, userText, notes, archived, dropped).filter(({ again }) => !again).map(({ quote: _quote, ...note }) => note);
}

// a fact keeps the quote it passed on, so a held batch rechecks that one and never a turned-away twin
// asked: the notes the note-taker read, unless each `replaces` is known to have stood there; beside: the overflow rows it read
function acceptQuoted(facts: Fact[], userText: string | UserLine[], notes: string, archived = "", dropped: string[] = [], asked = notes, beside: string[] = [], replayed = false, side = ""): HeldNote[] {
  const given = Array.isArray(userText) ? userText : [{ text: userText }];
  // a card's own option is the user's answer, whoever wrote it
  const sources = replayed ? given : given.map((source) => source.choice !== undefined && source.choice === source.text ? source : { ...source, text: ownText(source) });
  const paragraphs = sources.filter(({ cardOnly }) => !cardOnly).map(({ text }) => text).join("\n\n").split(/\n\s*\n/).filter((paragraph) => !secretValue(paragraph));
  const lines = notes.split("\n");
  const span = decisionSpan(lines);
  const inSection = (target: string) => {
    const at = lines.findIndex((line) => sameLine(line, target));
    return Boolean(span && at > span[0] && at < span[1]);
  };
  // a line a decision and another entry both name is nobody's; of two facts the first takes it
  const spoken = new Set(facts.filter(({ kind, replaces }) => kind === "decision" && facts.filter((other) => other.replaces === replaces).length > 1).map(({ replaces }) => replaces));
  const out = new Set<string>();
  const left = (key: string) => [...out].some((row) => noteKey(row) === key);
  const current = new Map(currentPicks(archived).map((entry) => [pickKey(entry.key), entry] as const));
  const live = new Set(current.keys());
  const seen = new Set<string>();
  const decided = new Set<string>();
  const taken = new Set<string>();
  const cardNotes = new Map<string, CardNote>();
  // an older row there may not load, so a fact it holds is noted there again, unless its newest rows already say it
  const overflow = liveRows(side);
  const aside = new Set(overflow.rows.map(noteKey));
  const accept = (fact: Fact): HeldNote | null => {
    const { kind, quote, replaces } = fact;
    const outdated = fact.untrue ? replaces : undefined;
    // checked against the user's whole message before it was held: its quote alone can read as a one-time yes
    if (replayed) return plain(fact.fact, quote, outdated);
    const decision = kind === "decision";
    const key = fact.key?.replace(/\s+/g, " ").trim() ?? "";
    const noteTarget = Boolean(replaces && NOTED.test(replaces) && [...lines, ...beside, ...asked.split("\n")].some((other) => sameLine(other, replaces)));
    // a tweak naming a plain note instead of a current pick is a changed rule or habit, never dropped in silence
    const tweak = kind === "tweak" && (!noteTarget || live.has(pickKey(key)));
    const goal = kind === "goal";
    const stated = kind === "tweak" && !tweak ? namedFact(key, factLine(fact.fact)) : factLine(fact.fact);
    const line = goal && stated ? `Goal: ${stated}` : stated;
    // switching to an option the current pick beat is grounded in that pick's record
    const before = decision ? current.get(pickKey(key || line)) : undefined;
    let said = quote.trim() || ownWords(sources, fact.message_id, stated, decision);
    // the note-taker may quote the bot's "C it is" for the user's "actually c"
    if (before && !paragraphs.some((paragraph) => quotes(paragraph, said))) said = confirmed(sources, said, line, before) ?? said;
    if (!line || line.length > (decision || tweak ? DECISION_MAX : FACT_MAX) || !said || said.length > QUOTE_MAX) return null;
    if (!paragraphs.some((paragraph) => quotes(paragraph, said))) return null;
    const sensitive = decision || tweak || goal ? secretValue : secretLike;
    // the "Goal:" label's colon reads as a value handed over
    if (sensitive(stated) || sensitive(said)) return null;
    // the key is saved beside its value: a label in one and a value in the other are a secret together
    if (key && (decision || tweak) && (secretValue(`${key}\n${stated}`) || (!secretLike(key) && !secretLike(stated) && secretLike(`${key} ${stated}`)))) return null;
    const unlike = !quote.trim() && NEGATIVE.test(stated) !== NEGATIVE.test(said);
    if (unlike && !decision) return null;
    // the note-taker never saw a card-only line
    const quoting = sources.filter(({ text, cardOnly }) => !cardOnly && quotes(text, said));
    const identified = decision && fact.message_id != null ? quoting.filter(({ id }) => id === fact.message_id) : quoting;
    const own = identified.length ? identified : quoting;
    const at = own.at(-1)?.at ?? 0;
    if (own.length && own.every(({ text, tap }) => !tap && withdrawn(text, said))) return null;
    // the whole message is a one-time yes: over once done, so the most it does is end an answer that held it back
    const once = own.length > 0 && own.every(({ text, question, context }) => onceAnswer(text, question ?? asking(context)));
    if (once && !decision) {
      const old = tweak ? current.get(pickKey(key)) : undefined;
      if (!old || own[0]!.tap || !onHold(old.picked)) return null;
      const { text, question, context, thread } = own[0]!;
      return { line: `${key}: ${text}`, kind: "decision", pick: { kind: "pick", at, key, picked: text, said: text, typed: true, asked: question ?? (asking(context) || undefined), thread } };
    }
    if (tweak) {
      const id = `tweak ${pickKey(key)} ${squash(said)}`;
      // the change is in the user's own words, on a pick that is still current
      if (!pickKey(key) || !live.has(pickKey(key)) || seen.has(id) || !grounded(line, said, [{ text: said }])) return null;
      seen.add(id);
      return { line: `${key}: ${line}`, kind: "tweak", pick: { kind: "tweak", at, key, said } };
    }
    if (decision) {
      const source = quoting.find(({ questionId }) => fact.question_id != null && questionId === fact.question_id) ?? own[0];
      if (!source) return null;
      const thing = key || line;
      const named = pickKey(thing) === pickKey(line) ? line : `${thing}: ${line}`;
      const options = source.options ?? labeledOptions(source.context);
      const label = LABELED.exec(line)?.[1]?.toLowerCase();
      const namedOption = label && options.find((option) => LABELED.exec(option)?.[1]?.toLowerCase() === label);
      if (namedOption && !sameOption(namedOption, line)) return null;
      const continued = fact.question_id === source.prior?.questionId ? source.prior : undefined;
      const context = [source.context, continued?.context].filter(Boolean).join(" ");
      const known = sources.map((other) => other === source ? { ...source, context, pictures: [...(source.pictures ?? []), ...(continued?.pictures ?? [])] } : { text: other.text });
      if (before) known.push({ text: [before.key, before.picked, ...before.over].join("\n") });
      // a second pick on one question in the same lines is a change of mind: both land, in the order said
      const id = `pick ${pickKey(thing)} ${source.id ?? squash(said)}`;
      if (seen.has(id)) return null;
      // the option itself is the bot's own, so a key in another language does not count against it
      const backed = () => grounded(namedOption ? line : named, said, known, line) && userChose(line, said, [{ ...source, context }]);
      // a sentence of the bot is no name for what the user decided
      const lent = !before && words(key).length > 3 && !ASKED.test(source.context ?? "") && squash(source.context ?? "").includes(squash(key));
      if (!once && (unlike || lent || !backed())) {
        // turned away as a pick, it is never saved in the note-taker's words: the user's whole sentence, or nothing
        const whole = options.length || label || before || source.tap || !setsRule(line, said, source) ? "" : wholeSentence(source.text, said);
        return whole && whole.length <= FACT_MAX && !secretValue(whole) ? plain(whole, said, outdated) : null;
      }
      // an older Auto Notes line on this question leaves MEMORY.md for the timeline, named by the note-taker or not
      const question = source.question ?? source.context ?? "";
      const about = (row: string) => sameSubject(row, said) || ((source.tap || sameSubject(row, named)) && sameSubject(row, question));
      const listed = ((replaceable(replaces, lines, spoken) && !hasChildren(lines, replaces)) || ((source.tap || fact.untrue) && replaceable(replaces, beside, spoken) && !hasChildren(beside, replaces)))
        && (legacyLine(thing, [replaces], taken) === replaces || (fact.untrue && (inSection(replaces) || about(replaces)))) && !taken.has(replaces) ? replaces : undefined;
      const candidate = listed ?? legacyLine(thing, lines, taken);
      const old = candidate && candidate === replaces && !about(candidate) ? undefined : candidate;
      const target = once && old && !onHold(legacyPick(old, 0).line.replace(/^[^:]*:/, "")) ? undefined : old;
      const over = listOf(fact.over)
        .filter((option) => option.length <= DECISION_MAX && !secretLike(option) && pickKey(option) !== pickKey(line) && optionNamed(option, said, known, own))
        .slice(0, OPTIONS_MAX);
      const bare = once && !cardOver(source.text, over, []).length;
      if (once && !bare && !backed()) return null;
      const bound = identified.length === 1 ? identified[0] : undefined;
      const binding = validatePickBinding({
        key: thing, picked: line, over, messageId: fact.message_id, questionId: fact.question_id, picture: fact.picture,
        overPictures: fact.over_pictures == null ? undefined : listOf(fact.over_pictures),
      }, bound, before, sources.filter((other) => other !== bound && (quoting.includes(other) || offersOption(other, line))));
      // a card answer is filed in code from the user's own words: a note bound to its card only names its key, the options it beat and the line it replaces
      if (source.tap && source.id) {
        if (binding?.messageId === source.id && binding.questionId === source.questionId && !cardNotes.has(cardLine(source))) {
          if (target) taken.add(target);
          decided.add(squash(said));
          cardNotes.set(cardLine(source), { key: thing, over, binding, replaces: target });
        }
        return null;
      }
      if (target) taken.add(target);
      seen.add(id);
      live.add(pickKey(thing));
      decided.add(squash(said));
      const pick: Extract<PickChange, { kind: "pick" }> = { kind: "pick", at: binding?.at ?? source.at ?? 0, key: thing, picked: line, said };
      if (bare) Object.assign(pick, { picked: source.text, said: source.text, typed: true, asked: asking(source.context) || undefined });
      if (source.id) pick.binding = binding ?? "unbound";
      if (over.length && !bare) pick.over = over;
      if (target) pick.legacy = legacyPick(target, pick.at);
      const note: Note = { line: named, kind: "decision", pick };
      if (target) note.replaces = target;
      return note;
    }
    const source = own.find(({ id }) => fact.message_id != null && id === fact.message_id) ?? own.at(-1);
    if (quote.trim() && source) {
      const whole = wholeSentence(source.text, said);
      if (!whole) return null;
      if (NEGATIVE.test(stated) !== negativeInstruction(whole, said)) {
        return whole.length <= FACT_MAX && !secretLike(whole) ? plain(whole, said, outdated) : null;
      }
    }
    return plain(line, said, outdated);
  };
  const plain = (line: string, said: string, replaces: Fact["replaces"]): HeldNote | null => {
    if (decided.has(squash(said))) return null;
    const translated = /\P{ASCII}/u.test(said) !== /\P{ASCII}/u.test(line);
    const old = replaces && !out.has(replaces) && (!binds(replaces) || sameSubject(replaces, said) || (translated && sameSubject(replaces, line))) ? replaces : undefined;
    const target = replaceable(old, lines, spoken) && !inSection(old) && !hasChildren(lines, old) ? old : undefined;
    const row = !target && replaceable(old, beside, spoken) && side.split("\n").filter((other) => sameLine(other, old)).length === 1 ? old : undefined;
    const known = noteKey(line) || squash(line);
    if (seen.has(known)) return null;
    // a correction whose old line is gone and whose new one is there was made already
    const corrected = aside.has(known) && old && ![...lines, ...beside].some((row) => sameLine(row, old));
    // what an old line says is news again once it outdates another
    if (corrected || (!target && !row && !left(known) && [...lines, ...archived.split("\n")].some((note) => noteKey(note) === known))) {
      dropped.push("dup-line");
      return null;
    }
    // the line it corrects changed since the note-taker read it: asked again, never added beside the newer one
    if (old && !row && !lines.some((other) => sameLine(other, old)) && asked.split("\n").some((other) => sameLine(other, old))) {
      dropped.push(TARGET_CHANGED);
      return null;
    }
    seen.add(known);
    const note: HeldNote = { line, quote: said };
    if (row) note.beside = row;
    if (target) note.replaces = target;
    for (const gone of [target, row]) if (gone) out.add(gone);
    return note;
  };
  // decisions first, then tweaks, so a tweak can land on a pick made in the same lines
  const rank = (fact: Fact) => (fact.kind === "decision" ? 0 : fact.kind === "tweak" ? 1 : 2);
  const order = facts.map((fact, index) => ({ fact, index })).sort((a, b) => rank(a.fact) - rank(b.fact));
  const kept = new Map(order.filter(({ fact }) => fact.kind === "decision").map(({ fact, index }) => [index, accept(fact)] as const));
  // a card answer filed in code is current before the tweaks, which may qualify it
  const cards = cardAnswers(given, cardNotes, archived);
  for (const { pick } of cards) for (const key of [pick?.key, pick?.kind === "pick" ? pick.noted : undefined]) if (key) live.add(pickKey(key));
  const chain = (fact: Fact) => {
    const after: Fact[] = [];
    for (let next = fact.until, visited = new Set<Fact>([fact]); next && !visited.has(next); next = next.until) {
      visited.add(next);
      after.push(next);
    }
    return after;
  };
  for (const { fact, index } of order.filter(({ fact }) => fact.kind !== "decision").sort((a, b) => chain(a.fact).length - chain(b.fact).length || rank(a.fact) - rank(b.fact))) {
    if (chain(fact).some((later) => kept.get(facts.indexOf(later)))) continue;
    kept.set(index, accept(fact));
  }
  const picked = (decision: boolean) => facts.flatMap((fact, index) => (fact.kind === "decision") === decision ? kept.get(index) ?? [] : []);
  const rest = picked(false);
  const again = new Set(endsOn(overflow, rest.filter((note) => !note.kind && !note.replaces && !note.beside && !left(noteKey(note.line)))));
  for (const _note of again) dropped.push("dup-line");
  return [...picked(true), ...cards, ...rest.map((note) => (again.has(note) ? { ...note, again: true } : note))];
}

/** The first of `notes` that the file already ends on, in their order. */
function endsOn({ rows, dates }: Pick<ReturnType<typeof liveRows>, "rows" | "dates">, notes: HeldNote[]): HeldNote[] {
  const newest = newestOf(dates);
  let there = notes.length;
  // a last row a hand edit dated behind another is not the newest
  while (there && notes.slice(0, there).some(({ line }, index) => rows.at(index - there) !== line || (dates.at(index - there) || newest) < newest)) there--;
  return notes.slice(0, there);
}

// a long card question is cut in the middle: two questions that open alike differ at the end, a topic set first stays; a cut another card holds is a different question, cut at the end
function questionKey(question: string, held: (key: string) => boolean): string {
  const chars = [...question];
  if (chars.length <= KEY_MAX) return question;
  const middle = `${chars.slice(0, 27).join("").trimEnd()}...${chars.slice(-30).join("").trimStart()}`;
  return held(middle) ? `${chars.slice(0, KEY_MAX - 3).join("").trimEnd()}...` : middle;
}

type CardNote = { key: string; over: string[]; binding: PickBinding; replaces?: string };
// one message can answer two cards
const cardLine = (source: UserLine) => `${source.id}\n${source.questionId}`;

const legacyPick = (target: string, at: number) => {
  const old = NOTED.exec(target);
  return { day: old?.[2] ?? day(at), line: old?.[1] ?? target.replace(/^\s*[-*+]\s+/, "") };
};

/** Every card answer, each a pick in the user's own words under its card; the note-taker's note on it adds only a key no other question holds, the options it beat and the line it replaces. */
function cardAnswers(sources: UserLine[], noted: Map<string, CardNote>, archived: string): HeldNote[] {
  const entries = parseTimeline(archived).entries;
  const keys = new Map<string, string>();
  return sources.flatMap((source) => {
    const question = source.question?.replace(/\s+/g, " ").trim();
    const said = source.text.trim();
    // the option replyTurns read off the card itself, else the user's words as typed
    const picked = source.choice ?? said;
    // screened on the value filed too: a letter's option was not in the typed text
    if (!source.tap || !source.id || !question || !said || secretValue(question) || secretValue(said) || secretValue(picked)) return [];
    const note = noted.get(cardLine(source));
    // bound by the card's own question and options: bot words before a card with no buttons never decide it
    const binding = note?.binding ?? validatePickBinding({ key: question, picked, over: [] }, { ...source, context: [question, ...(source.options ?? [])].join("\n") });
    if (!binding) return [];
    const held = (key: string) => [...keys].some(([id, other]) => id !== binding.questionId && pickKey(other) === pickKey(key))
      || entries.some((entry) => !entry.replacedBy && !entry.kind && entry.questionId !== binding.questionId && pickKey(entry.key) === pickKey(key));
    // a card keeps the key it is filed under, so a revised answer replaces the older one
    const key = keys.get(binding.questionId) ?? entries.findLast((entry) => !entry.kind && entry.questionId === binding.questionId)?.key
      ?? (note && !held(note.key) ? note.key : questionKey(question, held));
    keys.set(binding.questionId, key);
    const pick: Extract<PickChange, { kind: "pick" }> = { kind: "pick", at: binding.at, key, asked: question, picked, said, binding, tapped: true };
    if (!TALK_CHOICE.test(picked.replace(PICK_RECOMMENDATION, " ").trim())) {
      const over = cardOver(picked, source.options ?? [], note?.over ?? []).filter((option) => !secretLike(option));
      const recommended = source.typedAnswer ? undefined : source.options?.find((option) => PICK_RECOMMENDATION.test(option));
      if (recommended && recommended.trim() !== picked && !secretLike(recommended) && !over.includes(recommended)) {
        pick.over = [recommended, ...over];
      } else if (over.length) pick.over = over;
    }
    if (note && pickKey(note.key) !== pickKey(key)) pick.noted = note.key;
    if (source.typedAnswer) pick.typed = true;
    if (source.revises) pick.revises = true;
    if (note?.replaces) pick.legacy = legacyPick(note.replaces, pick.at);
    const filed: HeldNote = { line: `${key}: ${picked}`, kind: "decision", pick };
    if (note?.replaces) filed.replaces = note.replaces;
    return [filed];
  });
}

function day(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// Only standalone bullets can be retired by their words. A child goes with its parent.
function singleRows(text: string) {
  const lines = text.split(/\r?\n/);
  const head = [OVERFLOW_HEAD, MEMORY_SEED].find((start) => text.replaceAll("\r\n", "\n").startsWith(start));
  const skip = head ? head.split("\n").length - 1 : Number(lines[0] === "# Memory");
  return deskNotes(lines).flatMap(({ at, end, needs }) => {
    const row = lines[at]!;
    if (end !== at + 1 || !NOTED.test(row) || hasChildren(lines, row, at)) return [];
    const under = needs.filter((index) => index >= skip).map((index) => lines[index]);
    return [{ at, row, key: [...under, row.slice(0, row.lastIndexOf("(noted "))].join("\n") }];
  });
}

function copyKeys(text: string, targets: (string | undefined)[], rows?: () => ReturnType<typeof singleRows>) {
  const wanted = new Set(targets.filter((target) => target && text.includes(target)));
  return wanted.size ? (rows ? rows() : singleRows(text)).filter(({ row }) => wanted.has(row)).map(({ key }) => key) : [];
}

function withoutCopies(text: string, keys: Set<string>, rows?: () => ReturnType<typeof singleRows>): string {
  // a cheap look first: reading every line of a long file for its heading holds the server up
  if (![...keys].some((key) => text.includes(key.slice(key.lastIndexOf("\n") + 1)))) return text;
  return withoutRows(text, (rows ? rows() : singleRows(text)).filter(({ key }) => keys.has(key)));
}

function standingOnce(text: string, row: string): string {
  const words = row.slice(0, row.lastIndexOf("(noted "));
  if (text.indexOf(words) === text.lastIndexOf(words)) return text;
  const rows = singleRows(text);
  const stands = rows.find((other) => other.row === row);
  return withoutRows(text, rows.filter(({ at, key }) => stands && key === stands.key && at !== stands.at));
}

/** The single rows of the overflow file that say what these keys say with every sign, whatever their day, and never under another heading. */
function saying(text: string, keys: Iterable<string>, rows?: () => ReturnType<typeof singleRows>) {
  const under = (key: string) => key.slice(0, key.lastIndexOf("\n") + 1);
  const exact = (part: string) => squash(part.replace(/^\s*[-*+]\s+/, ""));
  const said = [...keys].map((key) => ({ words: exact(key.slice(under(key).length)), head: under(key) })).filter(({ words }) => words);
  const near = text.toLowerCase();
  const first = said.map(({ words }) => words.split(" ")[0]!).filter((word) => near.includes(word));
  if (!first.length) return [];
  return (rows ? rows() : singleRows(text)).filter(({ row, key }) => {
    const head = under(key);
    return first.some((word) => row.toLowerCase().includes(word)) && said.some((old) => old.words === exact(key.slice(head.length)) && (head === "" || head === old.head));
  });
}

const withoutRows = (text: string, rows: Array<{ at: number }>) => {
  const gone = new Set(rows.map(({ at }) => at));
  return gone.size ? text.split("\n").filter((_, at) => !gone.has(at)).join("\n") : text;
};

const stampedRow = (line: string, stamp: string, old?: string) => `${old?.match(/^\s*[-*+]\s+/)?.[0] ?? "- "}${line} (noted ${stamp})`;

/** MEMORY.md with replaced lines swapped in place, a replaced decision line taken out (the timeline keeps it) and the rest appended. */
export function appendNotes(raw: string, notes: Note[], now: number): string {
  const base = raw.trim() ? raw : MEMORY_SEED;
  const stamp = day(now);
  const lines = base.split("\n");
  const added: string[] = [];
  const out = new Set<string>();
  for (const { line, replaces, kind } of notes) {
    const at = replaces === undefined ? [] : lines.flatMap((current, index) => (sameLine(current, replaces) ? [index] : []));
    if (kind) {
      if (kind === "decision" && at.length === 1 && !hasChildren(lines, replaces!) && deskNotes(lines).some((note) => note.at === at[0] && note.end === note.at + 1)) lines.splice(at[0]!, 1);
      continue;
    }
    const swaps = replaces && at.length === 1 && !hasChildren(lines, replaces);
    // words an earlier note here took out were said again, so they stand below it
    if (swaps && !out.has(noteKey(line))) lines[at[0]!] = stampedRow(line, stamp, replaces) + (lines[at[0]!]!.endsWith("\r") ? "\r" : "");
    else added.push(stampedRow(line, stamp, swaps ? lines.splice(at[0]!, 1)[0] : undefined));
    if (swaps) out.add(noteKey(replaces));
  }
  const swapped = lines.join("\n");
  if (!added.length) return swapped;
  const head = `${liveRows(swapped).close}${decisionSpan(lines)?.[1] === lines.length ? "\n## Notes\n" : ""}`;
  return `${swapped.endsWith("\n") ? swapped : `${swapped}\n`}${head}${added.map((line) => `${line}\n`).join("")}`;
}

export function noteSummary(facts: string[]): string {
  const joined = facts.join(", ");
  return joined.length > SUMMARY_MAX ? `${joined.slice(0, SUMMARY_MAX - 3).trimEnd()}...` : joined;
}

/** The pending rows, scanned from the newest end until every id is found. */
export function pendingRows(messages: readonly Message[], ids: string[]): Map<string, Message> {
  const wanted = new Set(ids);
  const found = new Map<string, Message>();
  for (let i = messages.length - 1; i >= 0 && found.size < wanted.size; i -= 1) {
    const message = messages[i]!;
    if (wanted.has(message.id)) found.set(message.id, message);
  }
  return found;
}

function helperUnavailable(error: unknown): boolean {
  return error instanceof SignInRequired || (error instanceof Error && "code" in error && error.code === "ENOENT");
}

interface PassLog {
  botId: string;
  threadId: string;
  lines?: number;
  facts?: number;
  decisions?: number;
  replaced?: number;
  tweaks?: number;
  ms: number;
  output?: number;
  result: "saved" | "none" | "busy" | "conflict" | "error" | "unparsed";
}

interface Batch {
  ids: string[];
  // owed cards it files
  owes?: string[];
  facts: Fact[];
  source: Array<UserLine & { id: string }>;
  // when it was noted: a retry on a later day never outranks what was said in between
  at?: number;
  // accepted before a restart, since asking the note-taker again can word them another way
  notes?: HeldNote[];
  // its picks are in the timeline, held only for MEMORY.md
  picked?: boolean;
  // its repeats were logged on an earlier try
  logged?: boolean;
  // the notes the note-taker read, with the overflow rows
  asked?: string;
  // on disk before the rows are, so a retry sees how far each write got
  wrote?: Array<z.infer<typeof wroteSchema>>;
}

/** Notes passing facts from new user lines into MEMORY.md once a 1:1 chat goes quiet. Never on the reply path. */
export function createMemoryPass(deps: MemoryPassDeps): MemoryPass {
  const now = deps.now ?? Date.now;
  const statePath = join(deps.dataDir, STATE_FILE);
  const pending = new Map<string, string[]>();
  const foreign = new Map<string, string[]>();
  const owedCards = new Map<string, string[]>();
  // generated but unsaved, so a busy turn or a moved revision never pays for the same batch twice
  const held = new Map<string, Batch>();
  const replays = new Map<string, Pick<Batch, "ids" | "at" | "picked" | "wrote"> & { notes: HeldNote[] }>();
  const past = new Map<string, Array<z.infer<typeof pastSchema>>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const queue: Array<{ botId: string; threadId: string }> = [];
  const running = new Map<string, { botId: string; done: Promise<void>; controller: AbortController }>();
  // a pass asked for while one runs: the running one read its rows first
  const again = new Set<string>();
  // the batch last asked again after a failed reply, so the same rows are never asked a third time
  const retried = new Map<string, string>();
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  let disposed = false;
  const roomKey = (botId: string, threadId: string) => JSON.stringify([botId, threadId]);
  const roomSource = (key: string): [string, string] | undefined => {
    try {
      const value: unknown = JSON.parse(key);
      return Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "string") ? value as [string, string] : undefined;
    } catch {
      return undefined;
    }
  };
  function pickRows(thread: string, ids: string[]): Map<string, Message> {
    if (!ids.length) return new Map();
    if (ids.length === 1 && deps.store.row) {
      const row = deps.store.row(thread, ids[0]!);
      return row ? new Map([[row.id, row]]) : new Map();
    }
    const rows = deps.store.rowsFrom?.(thread, new Set(ids)) ?? deps.store.messagesFor(thread);
    const messages = pendingRows(rows, ids);
    const reports = [...messages.values()].flatMap(({ card }) => card?.came ? [card.came.messageId] : []);
    for (const [id, row] of pendingRows(rows, reports)) messages.set(id, row);
    return messages;
  }
  const sourceThread = (key: string) => roomSource(key)?.[1] ?? key;
  const sourceBot = (key: string) => {
    const room = roomSource(key);
    return room ? deps.store.groupByThread(room[1])?.memberIds?.includes(room[0]) ? deps.store.bot?.(room[0]) : undefined : deps.store.botByThread(key);
  };
  const busy = (botId: string, key: string) => deps.busy(botId, sourceThread(key));
  const orders = createMainOrders(deps, row => {
    if (!eligibleRow(row) || row.call?.notice || row.call?.order) return "";
    const typing = (words: string) => userTyping(words, true, false, "order").replace(CONTEXT_TAGS, " ").trim();
    const typed = typing(row.text);
    return typed && row.pasted?.length ? typing(withoutPastes(row.text, row)) : typed;
  }, () => saveSoon());

  let claim = false;
  try {
    const state = stateSchema.parse(JSON.parse(readFileSync(statePath, "utf8")));
    const restored = Boolean(state.host && deps.host && state.host !== deps.host);
    if (deps.ownerChat) {
      for (const [key, due] of Object.entries(state.orders ?? {})) orders.restore(key, { ...due, foreign: restored || due.foreign });
    }
    for (const [threadId, ids] of Object.entries(state.threads)) {
      if (!ids.length) continue;
      pending.set(threadId, ids);
      const theirs = restored ? ids : state.foreign?.[threadId];
      if (theirs?.length) foreign.set(threadId, [...theirs]);
      if (deps.ownerChat && !roomSource(threadId) && !orders.pending.has(threadId)) orders.restore(threadId, { at: 0, foreign: Boolean(theirs?.length) });
    }
    for (const [threadId, cards] of Object.entries(state.owed ?? {})) if (cards.length) owedCards.set(threadId, cards);
    for (const [threadId, batch] of Object.entries(state.held ?? {})) {
      replays.set(threadId, batch);
      held.set(threadId, { ...batch, facts: [], source: [] });
    }
    for (const [threadId, owed] of Object.entries(state.past ?? {})) past.set(threadId, owed);
    claim = Boolean(deps.host && state.host !== deps.host);
  } catch {
    // first run or unreadable: start empty
  }

  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    try {
      const state: z.infer<typeof stateSchema> = { host: deps.host, threads: Object.fromEntries(pending) };
      if (replays.size) state.held = Object.fromEntries(replays);
      if (foreign.size) state.foreign = Object.fromEntries(foreign);
      if (orders.pending.size) state.orders = Object.fromEntries(orders.pending);
      if (owedCards.size) state.owed = Object.fromEntries(owedCards);
      if (past.size) state.past = Object.fromEntries(past);
      writeFileAtomic(statePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`[memory-pass] state save failed (${error instanceof Error ? error.name : "error"})`);
    }
  };
  // stamp a legacy or copied file at once, so a copy taken before the next save cannot run these rows again
  if (claim) save();
  const saveSoon = () => {
    if (saveTimer || disposed) return;
    saveTimer = setTimeout(save, SAVE_DELAY_MS);
    saveTimer.unref?.();
  };

  const arm = (botId: string, threadId: string) => {
    clearTimeout(timers.get(threadId));
    const timer = setTimeout(() => {
      timers.delete(threadId);
      enqueue(botId, threadId);
    }, IDLE_MS);
    timer.unref?.();
    timers.set(threadId, timer);
  };

  const retryOnce = (botId: string, threadId: string, ids: string[]) => {
    const batch = ids.join(" ");
    if (retried.get(threadId) === batch) return;
    retried.set(threadId, batch);
    arm(botId, threadId);
  };

  const enqueue = (botId: string, threadId: string) => {
    const active = running.get(threadId);
    if (disposed || queue.some((item) => item.threadId === threadId)) return;
    if (active && !active.controller.signal.aborted) {
      again.add(threadId);
      return;
    }
    clearTimeout(timers.get(threadId));
    timers.delete(threadId);
    queue.push({ botId, threadId });
    pump();
  };

  const warnOnce = (reason: string) => {
    if (warned) return;
    warned = true;
    console.warn(`[memory-pass] skipping note passes: ${reason}`);
  };

  const log = (fields: PassLog) => console.info(`[memory-pass] ${JSON.stringify(fields)}`);

  const drop = (threadId: string, ids: string[]) => {
    const taken = new Set(ids);
    const rest = (pending.get(threadId) ?? []).filter((id) => !taken.has(id));
    if (rest.length) pending.set(threadId, rest);
    else pending.delete(threadId);
    const theirs = foreign.get(threadId)?.filter((id) => !taken.has(id));
    if (theirs?.length) foreign.set(threadId, theirs);
    else foreign.delete(threadId);
    save();
  };

  const done = (threadId: string, ids: string[], owes: string[] = []) => {
    held.delete(threadId);
    replays.delete(threadId);
    const rest = (owedCards.get(threadId) ?? []).filter((id) => !owes.includes(id));
    if (rest.length) owedCards.set(threadId, rest);
    else owedCards.delete(threadId);
    settlePast(threadId);
    drop(threadId, ids);
  };

  const hold = (threadId: string, batch: Batch, notes: HeldNote[]) => {
    held.set(threadId, batch);
    replays.set(threadId, { ids: batch.ids, at: batch.at, notes: notes.map((note) => ({ line: note.line, replaces: note.replaces, beside: note.beside, kind: note.kind, quote: note.quote, again: note.again })), picked: batch.picked, wrote: batch.wrote });
    save();
  };

  // a file that is there but cannot be read throws: taken for an empty one, it would be written over
  const read = (botId: string) => {
    try {
      return readFileSync(notesPath(botId), "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      return "";
    }
  };

  const notesPath = (botId: string, side = false) => join(ensureWorkspace(botId), side ? `memory/${OVERFLOW_FILE}` : "MEMORY.md");
  // the rows beside MEMORY.md load only in the owner's own chat
  const notesOf = (botId: string, threadId: string) => {
    const owner = !roomSource(threadId) && !deps.isRoomTask?.(threadId);
    const { own, side, all } = savedNotes(botId);
    return { owner, all: owner ? all : own, beside: owner ? side.split("\n") : [] };
  };

  /** The history gets an old row only once the files show that its save landed; one that never did is forgotten with its batch. The caller saves. */
  const settlePast = (threadId: string) => {
    const owed = past.get(threadId);
    const botId = sourceBot(threadId)?.id;
    if (!owed) return;
    let rest: typeof owed = [];
    try {
      if (botId) {
        const [main, side, timeline] = [read(botId), readMemoryTopic(botId, OVERFLOW_FILE) ?? "", readMemoryTopic(botId, PICKS_FILE) ?? ""];
        const rows = new Set(`${main}\n${side}`.split("\n").map((row) => row.trimEnd()));
        const bodies = new Set([...rows].map((row) => squash(NOTED.exec(row)?.[1] ?? row.replace(/^\s*[-*+]\s+/, ""))));
        const picked = new Set(timeline.split(/\r?\n/).flatMap((line) => {
          const match = /^- Picked: (?:~~)?(.*?)(?:~~)?$/.exec(line);
          return match ? [squash(match[1]!)] : [];
        }));
        const stands = (by: string) => bodies.has(squash(by)) || picked.has(squash(by));
        const landed = owed.filter((entry) => entry.landed || (!rows.has(entry.row.trimEnd()) && stands(entry.by)));
        for (const entry of landed) entry.landed = true;
        if (replays.has(threadId)) rest = owed.filter((entry) => !landed.includes(entry));
        if (landed.length) {
          const history = readMemoryTopic(botId, REPLACED_FILE) ?? "";
          const told = landed.filter(({ text, times }) => history.split(/\r?\n/).filter((line) => line === text).length <= times);
          if (told.length) appendLines(join(ensureWorkspace(botId), "memory", REPLACED_FILE), `${history.trim() ? "" : "# Replaced notes\n\n"}${told.map(({ text }) => `${text}\n`).join("")}`);
        }
      }
    } catch (error) {
      console.warn(`[memory-pass] ${REPLACED_FILE} write failed (${error instanceof Error ? error.name : "error"})`);
      if (botId && !disposed) arm(botId, threadId);
      return;
    }
    if (rest.length) past.set(threadId, rest);
    else past.delete(threadId);
  };

  const land = (botId: string, threadId: string, batch: Batch, before: string, ms: number) => {
    let timeline: string | undefined;
    let raw = before;
    let side = "";
    let beside: string[] = [];
    try {
      timeline = readMemoryTopic(botId, PICKS_FILE) ?? "";
      side = readMemoryTopic(botId, OVERFLOW_FILE) ?? "";
      // past the load budget notes only go below what is there, so an edit made during the call never holds them back
      if (batch.wrote || pastBudget(before)) raw = read(botId);
      beside = notesOf(botId, threadId).beside;
    } catch (error) {
      held.set(threadId, batch);
      log({ botId, threadId, lines: batch.source.length, ms, result: "error" });
      console.warn(`[memory-pass] ${timeline === undefined ? PICKS_FILE : "MEMORY.md"} read failed (${error instanceof Error ? error.name : "error"})`);
      return arm(botId, threadId);
    }
    const dropped: string[] = [];
    // an edit since the batch was read takes its old rows off the branch, and they no longer back a note
    const live = deps.store.onActivePath(sourceThread(threadId), batch.source.map(({ id }) => id));
    const source = batch.source.filter(({ id }) => live.has(id));
    // the rows an earlier try got into a file: there they stay, whatever it could not finish
    const stamp = day(batch.at ?? now());
    const rowOf = ({ line, replaces, beside }: HeldNote) => stampedRow(line, stamp, replaces ?? beside);
    const standing = (aside: boolean) => {
      const there = new Set((aside ? side : raw).split("\n").map((line) => line.trimEnd()));
      const rows = (batch.wrote ?? []).filter((wrote) => Boolean(wrote.side) === aside).flatMap(({ text }) => text.split("\n").filter(Boolean));
      // from the first one gone on they land again, so what was said last stays last
      const gone = rows.findIndex((row) => !there.has(row));
      return new Set(gone < 0 ? rows : rows.slice(0, gone));
    };
    const inMain = standing(false), inSide = standing(true);
    const landedRow = (note: Note) => !note.kind && (inMain.has(rowOf(note)) || inSide.has(rowOf(note)));
    const earlier = inMain.size || inSide.size ? replays.get(threadId)?.notes : batch.notes;
    const facts = earlier?.filter((note) => !note.kind && !note.again && !landedRow(note)).map(({ line, quote, replaces, beside: row }) => ({ fact: line, quote: quote ?? line, replaces: replaces ?? row, untrue: true }));
    const all = earlier && facts
      ? [...earlier.filter((note) => note.kind || note.again || landedRow(note)), ...acceptQuoted(facts, facts.map(({ quote }) => ({ text: quote })), raw, timeline, dropped, facts.map(({ replaces }) => replaces).join("\n"), beside, true, side)]
      : acceptQuoted(batch.facts, source, raw, timeline, dropped, batch.asked, beside, false, side);
    const accepted = all.filter((note) => !note.again);
    const repeats = all.filter((note) => note.again);
    if (dropped.includes(TARGET_CHANGED)) {
      held.delete(threadId);
      replays.delete(threadId);
      settlePast(threadId);
      save();
      log({ botId, threadId, lines: batch.source.length, ms, result: "conflict" });
      return arm(botId, threadId);
    }
    if (!batch.logged) for (const reason of dropped) console.info(`[memory-pass] ${JSON.stringify({ result: "dropped", reason })}`);
    batch.logged = true;
    if (!accepted.length) {
      log({ botId, threadId, lines: batch.source.length, facts: 0, ms, result: "none" });
      return done(threadId, batch.ids, batch.owes);
    }
    // a turn may be writing MEMORY.md and its own save chip; retry after it
    if (busy(botId, threadId)) {
      held.set(threadId, batch);
      log({ botId, threadId, facts: accepted.length, ms, result: "busy" });
      return arm(botId, threadId);
    }
    const noted = accepted.filter((note) => !note.kind);
    const moved = accepted.filter((note) => note.kind === "decision" && note.replaces);
    const landing = new Map<PickChange, Note>();
    const changes = accepted.flatMap((note) => {
      const { pick } = note;
      if (!pick) return [];
      const change = { ...pick, at: pick.kind === "pick" && pick.binding && pick.binding !== "unbound" ? pick.binding.at : pick.at || now() };
      landing.set(change, note);
      return [change];
    });
    // before MEMORY.md drops a replaced decision line, so a failed write never loses it; a retry lands each pick once
    const unsaved = new Set<PickChange>();
    const ids = changes.flatMap((change) => {
      if (change.kind !== "pick" || !change.binding || change.binding === "unbound") return [];
      return [change.binding.questionId, change.binding.messageId];
    });
    const thread = sourceThread(threadId);
    const messages = pickRows(thread, ids);
    const landed = changes.length ? applyPicks(timeline, changes, unsaved, messages) : null;
    // a one-time yes is not saved, so no receipt names it
    const told = accepted.filter((note) => ![...unsaved].some((change) => landing.get(change) === note));
    if (landed) {
      try {
        writeFileAtomic(join(ensureWorkspace(botId), "memory", PICKS_FILE), landed.text, { mode: 0o600 });
      } catch (error) {
        held.set(threadId, batch);
        log({ botId, threadId, facts: accepted.length, ms, result: "error" });
        console.warn(`[memory-pass] ${PICKS_FILE} write failed (${error instanceof Error ? error.name : "error"})`);
        return arm(botId, threadId);
      }
    }
    const picked = Boolean(landed) || Boolean(batch.picked);
    // a correction of a row there, or a fact it holds already, stays in the overflow file; so does what MEMORY.md has no room for
    const sideKeys = new Set(liveRows(side).rows.map(noteKey));
    let aside = noted.filter((note) => inSide.has(rowOf(note)) || (!inMain.has(rowOf(note)) && (note.beside || (!note.replaces && sideKeys.has(noteKey(note.line))))));
    let full = false;
    if (noted.length || moved.length) {
      const own = noted.filter((note) => !aside.includes(note) && !inMain.has(rowOf(note)));
      let text = own.length || moved.length ? appendNotes(raw, [...own, ...moved], batch.at ?? now()) : raw;
      // what the overflow file holds already counts too, or a private note said beside it would load for everybody
      const there = [...repeats, ...aside].map(({ line }) => ({ line }));
      if (own.length && pastBudget(there.length ? appendNotes(text, there, batch.at ?? now()) : text)) {
        // at the limit a correction swaps in place only on its own subject, else its old line comes out and the new one goes beside
        const swaps = own.filter(({ line, quote, replaces }) => replaces && !sideKeys.has(noteKey(line)) && sameSubject(replaces, quote ?? line));
        text = appendNotes(raw, [...swaps, ...moved], batch.at ?? now());
        const fits = Buffer.byteLength(text, "utf8") <= MEMORY_LOAD_BYTES;
        if (!fits) text = moved.length ? appendNotes(raw, moved, batch.at ?? now()) : raw;
        aside = noted.filter((note) => aside.includes(note) || (own.includes(note) && (!fits || !swaps.includes(note))));
      }
      full = aside.length > 0 && (pastBudget(raw) || pastBudget(appendNotes(raw, aside.map(({ line }) => ({ line })), now())));
      let rawRows: ReturnType<typeof singleRows> | undefined;
      let sideRowsCache: ReturnType<typeof singleRows> | undefined;
      const mainRows = () => (rawRows ??= singleRows(raw));
      const sideRows = () => (sideRowsCache ??= singleRows(side));
      const said = new Set(noted.map((note) => note.line));
      const retired = (row?: string) => row && !said.has(NOTED.exec(row)?.[1] ?? "") ? row : undefined;
      const old = new Set([
        ...copyKeys(raw, [...noted, ...moved].map((note) => retired(note.replaces)), mainRows),
        ...copyKeys(side, [...aside.map((note) => note.beside), ...moved.map((note) => note.replaces)].map(retired), sideRows),
      ]);
      const baseText = text === raw;
      text = withoutCopies(text, old, baseText ? mainRows : undefined);
      // the new words may have stood there with an older day
      for (const note of own) if (note.replaces && !aside.includes(note)) text = standingOnce(text, rowOf(note));
      const topRows = aside.length ? (baseText ? mainRows().filter(({ key }) => !old.has(key)) : singleRows(text)) : [];
      const top = new Set(topRows.filter(({ key }) => !key.includes("\n")).map(({ row }) => noteKey(row)));
      if (aside.length && !text.includes(OVERFLOW_FILE)) {
        // with no spare line the pointer goes last with no line break, and only where the prompt still reads it
        const below = [appendNotes(text, [{ line: OVERFLOW_POINTER }], now()), `${text}- ${OVERFLOW_POINTER} (noted ${day(now())})`];
        text = below.find((next, index) => (!index || text.endsWith("\n")) && !pastBudget(next)) ?? text;
      }
      const wrote = [...batch.wrote ?? []];
      const holdWith = (entry?: (typeof wrote)[number]) => {
        if (entry) wrote.push(entry);
        hold(threadId, { ...batch, picked, wrote }, [...told, ...repeats]);
      };
      let conflict = false;
      let target = OVERFLOW_FILE;
      try {
        // new lines alone are appended, so a line another writer lands meanwhile stays, and count only once read back:
        // a writer may have put a new file in place of the one they went to
        const append = (beside: boolean, added: string) => {
          const path = notesPath(botId, beside);
          appendLines(path, added, (text) => holdWith({ side: beside, text }));
          return readFileSync(path, "utf8").includes(added);
        };
        const replaced = (readMemoryTopic(botId, REPLACED_FILE) ?? "").split(/\r?\n/);
        // the timeline takes no note from an answer given again, and only the head of a long one
        const shown = new Set(moved.length ? parseTimeline(landed?.text ?? timeline ?? "").entries.map(({ picked }) => picked) : []);
        const unfiled = moved.filter(({ replaces }) => !shown.has(legacyPick(replaces!, 0).line) && !text.includes(replaces!));
        const owed = [...(past.get(threadId) ?? [])];
        const tracked = [...noted, ...unfiled];
        if (tracked.some(({ replaces, beside }) => Boolean(replaces ?? beside))) {
          const rawLineSet = new Set(raw.split(/\r?\n/));
          const sideLines = side.split(/\r?\n/);
          const sideLineSet = new Set(sideLines);
          const rawByRow = new Map<string, string[]>();
          const rawByKey = new Map<string, string[]>();
          const sideByRow = new Map<string, string[]>();
          for (const { row, key } of mainRows()) {
            (rawByRow.get(row) ?? rawByRow.set(row, []).get(row)!).push(key);
            (rawByKey.get(key) ?? rawByKey.set(key, []).get(key)!).push(row);
          }
          for (const { row, key } of sideRows()) (sideByRow.get(row) ?? sideByRow.set(row, []).get(row)!).push(key);
          for (const { line, replaces, beside, pick } of tracked) {
            if (beside && hasChildren(sideLines, beside)) continue;
            const row = replaces ?? beside;
            if (!row || NOTED.exec(row)?.[1] === line || (!rawLineSet.has(row) && !sideLineSet.has(row))) continue;
            const gone = retired(row);
            const keys = gone ? (replaces ? rawByRow.get(gone) : sideByRow.get(gone)) ?? [] : [];
            const copies = [...keys.flatMap((key) => rawByKey.get(key) ?? []), ...saying(side, keys, sideRows).map((copy) => copy.row)];
            for (const each of new Set([row, ...copies].map((copy) => copy.trimEnd()))) {
              const text = `${NOTED.test(each) ? `${each.trim().slice(0, -1)}, ` : `${each.trim()} (`}replaced ${stamp} by: ${line})`;
              if (!owed.some((entry) => !entry.landed && entry.text === text)) {
                owed.push({
                  text,
                  row: each,
                  by: pick?.kind === "pick" ? pick.picked : line,
                  times: replaced.filter((kept) => kept === text).length + owed.filter((entry) => entry.landed && entry.text === text).length,
                });
              }
            }
          }
        }
        if (owed.length) past.set(threadId, owed);
        // first, so a failed write never loses a new value whose old line is gone
        const fresh = aside.filter((note) => !inSide.has(rowOf(note)) && !((note.replaces || note.beside) && top.has(noteKey(note.line))));
        const again = new Set(fresh.filter((note) => note.replaces || note.beside).map(({ line }) => noteKey(line)).filter((key) => sideKeys.has(key)));
        if (again.size || fresh.some((note) => note.beside)) {
          holdWith({ side: true, text: fresh.map(rowOf).join("\n") });
          const swaps = fresh.map(({ line, beside }) => ({ line, replaces: beside }));
          const stood = new Set(again.size ? singleRows(side).filter(({ row }) => again.has(noteKey(row)) && !fresh.some((note) => note.beside === row)).map(({ key }) => key) : []);
          conflict = !editOverflowRows(botId, (current) => current === side ? appendNotes(withoutCopies(side, stood), swaps, batch.at ?? now()) : undefined);
        } else if (fresh.length) {
          const rows = fresh.map((note) => `${rowOf(note)}\n`).join("");
          conflict = !append(true, `${side.trim() ? liveRows(side).close : OVERFLOW_HEAD}${rows}`);
        }
        target = "MEMORY.md";
        if (!conflict && text !== raw) {
          if (text.startsWith(raw)) conflict = read(botId) !== raw || !append(false, text.slice(raw.length));
          else {
            holdWith({ text: own.filter((note) => !aside.includes(note)).map(rowOf).join("\n"), retired: [...old] });
            conflict = saveMemoryFile(botId, text, rawRevision(raw)).conflict;
          }
        }
        target = OVERFLOW_FILE;
        // Once the swap lands, its old row and heading are gone from MEMORY.md.
        for (const swap of batch.wrote ?? []) {
          if (!swap.retired || !swap.text.split("\n").every((row) => inMain.has(row))) continue;
          for (const key of swap.retired) old.add(key);
        }
        // the new row stands, so what it corrects goes, and the copy of a fact MEMORY.md holds now
        const shared = noted.filter((note) => !aside.includes(note) && sideKeys.has(noteKey(note.line)));
        for (const key of copyKeys(text, shared.map(rowOf))) old.add(key);
        // each swap above saved the state first; a stop right after this one would lose the old words too
        if (!conflict && old.size && !wrote.length && past.has(threadId)) save();
        if (!conflict && old.size) conflict = !editOverflowRows(botId, (current) => withoutRows(current, saying(current, old)));
      } catch (error) {
        holdWith();
        log({ botId, threadId, facts: accepted.length, ms, result: "error" });
        console.warn(`[memory-pass] ${target} write failed (${error instanceof Error ? error.name : "error"})`);
        return arm(botId, threadId);
      }
      if (conflict) {
        holdWith();
        log({ botId, threadId, facts: accepted.length, ms, result: "conflict" });
        return arm(botId, threadId);
      }
      const files: Array<[NotedFile, Note[]]> = [["MEMORY.md", noted.filter((note) => !aside.includes(note))], [`memory/${OVERFLOW_FILE}`, aside]];
      for (const [name, notes] of files) if (notes.length) rememberNoted(ensureWorkspace(botId), notes.map(rowOf), name);
      deps.onSaved?.(botId);
    }
    const kept = told.filter((note) => !note.kind || picked);
    if (!kept.length) {
      log({ botId, threadId, lines: batch.source.length, facts: 0, ms, result: "none" });
      return done(threadId, batch.ids, batch.owes);
    }
    deps.store.appendMessage(sourceThread(threadId), {
      role: "bot",
      kind: "activity",
      tool: { name: MEMORY_SAVE_TOOL, ok: true, spoken: `${noteSummary(kept.map((note) => note.line))}${full ? ` (MEMORY.md is full, saved in memory/${OVERFLOW_FILE})` : ""}`, memoryBotId: botId },
    });
    log({
      botId, threadId, lines: batch.source.length, facts: noted.length, decisions: landed?.picks ?? 0, tweaks: landed?.tweaks ?? 0,
      replaced: (landed?.replaced ?? 0) + noted.filter((note) => note.replaces || note.beside).length, ms, result: "saved",
    });
    done(threadId, batch.ids, batch.owes);
  };

  const markOutdated = async (generate: NoteGenerator, facts: Fact[], notes: string, lines: UserLine[], signal: AbortSignal) => {
    const rows = new Set(notes.split(/\r?\n/));
    const origin = new Map<Fact, string>();
    const pairs: Array<{ old: string; fact: Fact; before?: Fact; target?: string }> = [];
    const asked = new Map<Fact, Set<string>>();
    const askTarget = (fact: Fact, target: string) => {
      const seen = asked.get(fact) ?? asked.set(fact, new Set()).get(fact)!;
      if (seen.has(target)) return;
      seen.add(target);
      pairs.push({ old: NOTED.exec(target)![1]!, fact, target });
    };
    for (const fact of facts) {
      if (!fact.replaces || !NOTED.test(fact.replaces) || !rows.has(fact.replaces)) continue;
      origin.set(fact, fact.replaces);
      askTarget(fact, fact.replaces);
    }
    if (!origin.size) return;
    // a mind changed twice before one save: the later words may outdate the earlier ones too, and are checked against the old note on their own
    const place = ({ message_id, quote }: Fact) => lines.findLastIndex(({ id, text }) => (message_id ? id === message_id : quotes(text, quote)));
    const told = facts.filter(({ kind }) => kind !== "decision" && kind !== "tweak").map((fact) => ({ fact, at: place(fact) })).sort((a, b) => a.at - b.at).map(({ fact }) => fact);
    for (const [at, before] of told.entries()) {
      const target = origin.get(before);
      if (!target) continue;
      for (const fact of told.slice(at + 1)) {
        if (!fact.replaces || (fact.replaces !== target && (origin.has(fact) || noteKey(fact.replaces) !== noteKey(before.fact)))) continue;
        if (!origin.has(fact)) origin.set(fact, target);
        pairs.push({ old: factLine(before.fact), fact, before });
        askTarget(fact, target);
      }
    }
    const now = ({ kind, key, fact, quote }: Fact) => factLine(`${(kind === "decision" || kind === "tweak") && key ? `${key}: ` : ""}${fact} ("${quote}")`);
    try {
      const gone = outdatedPairs(await generate(outdatedPrompt(pairs.map(({ old, fact }) => [old, now(fact)])), signal));
      for (const [at, { fact, before, target }] of pairs.entries()) {
        if (!gone.has(at)) continue;
        if (before) before.until ??= fact;
        else Object.assign(fact, { replaces: target, untrue: true });
      }
    } catch (error) {
      if (!signal.aborted) console.warn(`[memory-pass] both notes stay, the second look failed (${error instanceof Error ? error.name : "error"})`);
    }
  };

  const run = async (botId: string, threadId: string, signal: AbortSignal) => {
    const { store } = deps;
    const waiting = held.get(threadId);
    const reads = waiting ? !waiting.source.length : (pending.has(threadId) || owedCards.has(threadId)) && deps.generate(botId);
    // before the checks below: the chat can change while it loads
    if (reads && deps.enabled(botId) && store.loaded && !store.loaded(sourceThread(threadId))) await coldLoad(store, sourceThread(threadId));
    if (signal.aborted || !deps.enabled(botId)) return;
    if (past.has(threadId)) {
      settlePast(threadId);
      save();
    }
    const theirs = foreign.get(threadId);
    const source = theirs && sourceBot(threadId);
    // read now, not at startup: the bot's sync mapping can land after a restore
    if (source && chatSyncBotId(loadProfileSyncSettings(deps.dataDir), source.id)) drop(threadId, theirs);
    const ids = [...(pending.get(threadId) ?? [])];
    const owes = [...(owedCards.get(threadId) ?? [])];
    if (!ids.length && !owes.length) return;
    if (busy(botId, threadId)) return arm(botId, threadId);
    let raw: string;
    try {
      raw = read(botId);
    } catch (error) {
      console.warn(`[memory-pass] MEMORY.md read failed (${error instanceof Error ? error.name : "error"})`);
      return arm(botId, threadId);
    }
    const roomTask = deps.isRoomTask?.(sourceThread(threadId));
    const kept = held.get(threadId);
    if (kept) {
      const restored = kept.source.length === 0;
      const rows = restored && pendingRows(deps.store.messagesFor(sourceThread(threadId)), kept.ids);
      const live = rows && deps.store.onActivePath(sourceThread(threadId), kept.ids);
      if (!rows || kept.ids.every((id) => live && live.has(id) && eligibleRow(rows.get(id), { roomTask }))) {
        land(botId, threadId, kept, raw, 0);
        if ((pending.has(threadId) || owedCards.has(threadId)) && !held.has(threadId)) arm(botId, threadId);
        return;
      }
      held.delete(threadId);
      replays.delete(threadId);
      settlePast(threadId);
      save();
    }
    const generate = deps.generate(botId);
    if (!generate) return;
    const messages = deps.store.messagesFor(sourceThread(threadId));
    const rows = pendingRows(messages, ids);
    // a reply whose pass ran before the bot closed its card: filed under the card now, its notes already taken
    const closed = new Set([...pendingRows(messages, owes).values()].flatMap(({ card }) => card?.answeredBy && !ids.includes(card.answeredBy) ? [card.answeredBy] : []));
    for (const [id, row] of pendingRows(messages, [...closed])) rows.set(id, row);
    const live = deps.store.onActivePath(sourceThread(threadId), [...ids, ...closed]);
    const eligible = [...ids, ...closed].filter((id) => live.has(id) && eligibleRow(rows.get(id), { roomTask }));
    const replies = replyTurns(messages, eligible, join(deps.dataDir, "attachments"));
    // a group or joined-room Reply names whose message it answers; the bot words around it reach the helper labelled with who wrote them
    const group = deps.store.groupByThread(sourceThread(threadId));
    const lineOf = (id: string) => messages.findLast((message) => message.id === id);
    const nameOf = (name?: string) => name?.replace(CONTEXT_TAGS, " ").replace(/\s+/g, " ").trim() || undefined;
    const authorOf = (message: Message) => nameOf(message.author?.name ?? message.from?.name ?? (!group && message.role === "bot" ? sourceBot(threadId)?.name : undefined));
    const authorsOf = (ids: string[] = []) => [...new Set(ids.flatMap((id) => { const row = lineOf(id); return row ? [authorOf(row)] : []; }))].filter(Boolean).join(", ") || undefined;
    const typed = eligible.flatMap((id) => {
      const row = rows.get(id)!;
      const first = replies.get(id);
      // one line per card the reply answers; the note-taker reads it once
      return [first, ...(first?.also ?? [])].flatMap((reply, n) => {
        const cardOnly = n > 0 || closed.has(id);
        if (cardOnly && !reply?.cardId) return [];
        // a pasted tag cannot open or close a prompt block
        // a card answer is the user's own words after the question it quotes, whole
        const kind = reply?.answer === undefined ? undefined : reply.choice === reply.answer ? "option" as const : "answer" as const;
        const typing = (words: string) => userTyping(words, true, false, kind).replace(CONTEXT_TAGS, " ").trim();
        const words = reply?.answer ?? row.text!;
        // screened with its pastes in: a pasted label can name a typed secret
        const text = typing(words) && typing(kind === "option" ? words : withoutPastes(words, row));
        const pressed = Boolean(row.answersCard) && reply?.choice !== undefined && reply.choice === reply.answer;
        return text ? [{ id, reply, text, at: Math.max(row.actedAt ?? row.at, (reply?.edits ?? -Infinity) + 1), tap: Boolean(row.answersCard || reply?.cardId), pressed, cardOnly, files: attachedImages(row.text ?? "") }] : [];
      });
    });
    const lines = typed.sort((a, b) => a.at - b.at).map(({ id, reply, text, at, tap, pressed, cardOnly, files }) => {
      const line: UserLine & { id: string } = { id, text, at, thread: sourceThread(threadId) };
      if (tap) line.tap = true;
      if (tap && !pressed) line.typedAnswer = true;
      if (cardOnly) line.cardOnly = true;
      if (reply) {
        line.questionId = reply.questionId;
        line.context = reply.context ? replyContext(reply.context) : undefined;
        line.options = reply.options;
        line.pictures = reply.pictures;
        line.previousAnswerId = reply.previousAnswerId;
        line.invalidCard = reply.invalidCard;
        line.question = reply.question;
        line.choice = reply.choice;
        if (tap && onceAnswer(text, reply.question)) {
          const card = askCard(messages, reply.cardId!);
          const at = messages.lastIndexOf(rows.get(id)!);
          const before = card && pathPlaces(messages, namesCard).filter((place) => place < at).map((place) => messages[place]!).findLast((row) => row.answersCard === card.id || row.text?.startsWith(answerPrefix(card)));
          line.revises = before && !onceAnswer(cardAnswer(card!, before).answer, reply.question);
        }
        if (reply.prior) line.prior = { ...reply.prior, context: reply.prior.context ? replyContext(reply.prior.context) : undefined };
      }
      const { replyToId, repliedTo } = rows.get(id)!;
      const target = group && replyToId ? lineOf(replyToId) : undefined;
      // a local group's own rows carry no author snapshot
      const author = target ? authorOf(target) ?? (typedByHost(target) ? "themselves" : undefined) : nameOf(repliedTo);
      if (author) {
        line.repliedTo = author;
        if (line.context) line.contextFrom = authorsOf(reply?.contextIds);
        if (line.prior) line.priorFrom = authorsOf(reply?.prior?.contextIds);
      }
      if (files.length) line.files = files;
      return line;
    });
    if (!lines.length) return done(threadId, ids, owes);
    const asked = lines.filter(({ cardOnly }) => !cardOnly);
    if (!asked.length) return land(botId, threadId, { ids, owes, facts: [], source: lines, at: now() }, raw, 0);
    const notes = notesOf(botId, threadId);
    const loaded = loadMemory(botId, { owner: notes.owner });
    const started = now();
    const trace = startTurnTrace(() => ({ engine: generate.engine, botId, threadId, batchId: `${threadId}:${ids.join(":")}`, sourceMessageIds: ids, sourceSendIds: ids.flatMap((id) => rows.get(id)?.sendId ? [rows.get(id)!.sendId!] : []) }));
    const endPass = trace?.span("background_pass");
    let request = 0;
    let outcome = "helper-failed";
    let output: string;
    try {
      const shown = loaded ? shownMemory(loaded) : "";
      const older = notes.owner ? olderNotes(notes.all, shown, asked.flatMap(({ text, question }) => (question ? [text, question] : [text]))) : [];
      output = await generate(notePrompt(shown, asked, pickKeysList(readMemoryTopic(botId, PICKS_FILE), asked.map(({ text }) => text).join("\n")), older), signal, trace ? (usage, id) => {
        request++;
        trace.request(id ?? `helper:${request}`, usage);
      } : undefined);
      outcome = "helper-settled";
    } catch (error) {
      if (disposed || signal.aborted || !deps.enabled(botId)) return;
      if (helperUnavailable(error)) {
        return warnOnce("engine CLI missing or signed out");
      }
      log({ botId, threadId, lines: lines.length, ms: now() - started, result: "error" });
      return retryOnce(botId, threadId, ids);
    } finally {
      if (trace && !request) trace.request("helper:unknown", undefined);
      endPass?.();
      trace?.finish(signal.aborted ? "cancelled" : outcome);
    }
    // switched off mid-pass: write nothing, and the dropped ids stay dropped
    if (disposed || signal.aborted || !deps.enabled(botId)) return;
    const rejected: unknown[] = [];
    const facts = parseFacts(output, rejected);
    if (facts === null) {
      log({ botId, threadId, lines: lines.length, ms: now() - started, output: output.length, result: "unparsed" });
      return retryOnce(botId, threadId, ids);
    }
    // the note-taker often copies the line without its bullet
    if (notes.owner) for (const fact of facts) if (fact.replaces && !NOTED.test(fact.replaces) && NOTED.test(`- ${fact.replaces}`)) fact.replaces = `- ${fact.replaces}`;
    await markOutdated(generate, facts, notes.all, asked, signal);
    if (disposed || signal.aborted || !deps.enabled(botId)) return;
    const pendingIds = new Set<string>();
    for (const entry of rejected) {
      const source = z.object({ message_id: stated, quote: stated }).safeParse(entry).data;
      const matching = asked.filter(({ id, text }) => source?.message_id ? id === source.message_id : source?.quote && quotes(text, source.quote));
      if (matching.length !== 1 || !matching[0]!.id) return retryOnce(botId, threadId, ids);
      pendingIds.add(matching[0]!.id);
    }
    if (pendingIds.size) retryOnce(botId, threadId, [...pendingIds]);
    else retried.delete(threadId);
    land(botId, threadId, { ids: ids.filter((id) => !pendingIds.has(id)), owes, facts, source: lines, at: now(), asked: notes.all }, raw, now() - started);
  };

  const pump = () => {
    for (let i = 0; i < queue.length && running.size < MAX_PASSES; ) {
      const { botId, threadId } = queue[i]!;
      if ([...running.values()].some((pass) => pass.botId === botId)) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      if (busy(botId, threadId)) {
        arm(botId, threadId);
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PASS_TIMEOUT_MS);
      timer.unref?.();
      const pass = { botId, controller, done: Promise.resolve() };
      running.set(threadId, pass);
      // started off the caller's stack, so a settling turn never waits on a pass
      pass.done = Promise.resolve().then(() => run(botId, threadId, controller.signal))
        .catch((error) => console.warn(`[memory-pass] pass failed (${error instanceof Error ? error.name : "error"})`))
        .finally(() => {
          clearTimeout(timer);
          running.delete(threadId);
          if (again.delete(threadId)) enqueue(botId, threadId);
          pump();
        });
    }
  };

  const unsubscribe = deps.store.onChange((change: StoreChange) => {
    if (disposed) return;
    if (change.type === "thread.deleted") return orders.forget(change.threadId);
    if (deps.ownerChat && (change.type === "thread" || (change.type === "message" && change.branched))) {
      orders.recheck(change.threadId);
    } else if (deps.ownerChat && (change.type === "message" || (change.type === "message.patch" && change.message.queueId)) && eligibleRow(change.message)) {
      orders.typed(change.threadId, change.message, change.imported);
    }
    if (change.type === "bot.deleted" || (change.type === "bot" && !deps.enabled(change.botId))) return stop();
    const targetsOf = (threadId: string) => {
      const group = deps.store.groupByThread(threadId);
      const bot = group ? undefined : deps.store.botByThread(threadId);
      const targets = group ? (group.memberIds ?? []).map((id) => deps.store.bot?.(id)).filter((bot) => bot !== undefined && bot !== null) : bot ? [bot] : [];
      return targets.filter((target) => deps.enabled(target.id)).map((target) => ({ botId: target.id, key: group ? roomKey(target.id, threadId) : threadId }));
    };
    // A report can arrive on either side of the pass that files the answer, and on a card another PC sends back.
    if (change.type === "message.patch" && change.message.card?.askUser && change.message.card.came) {
      const { message, threadId } = change;
      const { messageId, answerId } = change.message.card.came;
      const source = pickRows(threadId, [messageId]).get(messageId);
      for (const { botId } of targetsOf(threadId)) {
        try {
          const text = readMemoryTopic(botId, PICKS_FILE);
          if (!text?.includes(message.id)) continue;
          const notes = parseTimeline(text);
          const pick = notes.entries.find((entry) => entry.thread === threadId && entry.questionId === message.id && entry.messageId === answerId);
          if (!pick || !saveReport(pick, message, source)) continue;
          writeFileAtomic(join(ensureWorkspace(botId), "memory", PICKS_FILE), renderTimeline(notes), { mode: 0o600 });
          deps.onSaved?.(botId);
        } catch (error) {
          console.warn(`[memory-pass] ${PICKS_FILE} report failed (${error instanceof Error ? error.name : "error"})`);
        }
      }
    }
    // a card the bot closed as answered in chat: its reply's pass may be over, so the next one files it under the card
    if (change.type === "message.patch" && change.message.card?.askUser && change.message.card.answeredBy && !deps.store.importingSync) {
      for (const { botId, key } of targetsOf(change.threadId)) {
        const cards = owedCards.get(key) ?? [];
        if (!cards.includes(change.message.id)) owedCards.set(key, [...cards, change.message.id].slice(-MAX_PENDING));
        if (!pending.has(key)) arm(botId, key);
      }
      return saveSoon();
    }
    if (change.type !== "message" || change.imported) return;
    const { message, threadId } = change;
    if (!eligibleRow(message, { allowQueued: true })) return;
    // A queued 1:1 message can become typed input in place when it sends.
    if (message.queued && deps.store.groupByThread(threadId)) return;
    let queued = false;
    for (const { key } of targetsOf(threadId)) {
      const ids = pending.get(key) ?? [];
      if (!ids.includes(message.id)) pending.set(key, [...ids, message.id].slice(-MAX_PENDING));
      clearTimeout(timers.get(key));
      timers.delete(key);
      queued = true;
    }
    if (queued) saveSoon();
  });

  const stop = () => {
    const off = (threadId: string) => {
      const bot = sourceBot(threadId);
      return !bot || !deps.enabled(bot.id);
    };
    for (const [threadId, timer] of timers) {
      if (!off(threadId)) continue;
      clearTimeout(timer);
      timers.delete(threadId);
    }
    for (let i = queue.length - 1; i >= 0; i -= 1) if (off(queue[i]!.threadId)) queue.splice(i, 1);
    for (const [threadId, pass] of running) if (off(threadId)) pass.controller.abort();
    for (const threadId of held.keys()) if (off(threadId)) held.delete(threadId);
    for (const threadId of replays.keys()) if (off(threadId)) replays.delete(threadId);
    const before = pending.size;
    for (const threadId of pending.keys()) if (off(threadId)) pending.delete(threadId);
    for (const threadId of foreign.keys()) if (!pending.has(threadId)) foreign.delete(threadId);
    for (const threadId of orders.pending.keys()) if (off(threadId)) orders.forget(threadId);
    const owing = owedCards.size + past.size;
    for (const threadId of owedCards.keys()) if (off(threadId)) owedCards.delete(threadId);
    for (const threadId of past.keys()) if (off(threadId)) settlePast(threadId);
    if (pending.size !== before || owedCards.size + past.size !== owing) save();
  };

  stop();
  for (const threadId of new Set([...pending.keys(), ...owedCards.keys(), ...past.keys()])) {
    const bot = sourceBot(threadId);
    if (!bot) continue;
    arm(bot.id, threadId);
  }

  return {
    mainOrder: orders.block,
    onProbed: orders.onProbed,
    onSettled(botId, threadId, flush) {
      const group = deps.store.groupByThread(threadId);
      const targets = group ? (group.memberIds ?? []).map((id) => ({ botId: id, key: roomKey(id, threadId) })) : [{ botId, key: threadId }];
      for (const { botId, key } of targets) {
        const count = (pending.get(key)?.length ?? 0) + (owedCards.get(key)?.length ?? 0) + (past.get(key)?.length ?? 0);
        if (disposed || !count || !deps.enabled(botId)) continue;
        if (flush || count >= BATCH_MESSAGES || held.has(key)) enqueue(botId, key);
        else arm(botId, key);
      }
    },
    onTurn(botId) {
      for (const pass of running.values()) if (pass.botId === botId) pass.controller.abort();
    },
    onConfigChanged() {
      if (!disposed) stop();
    },
    async idle() {
      await orders.idle();
      while (running.size) await Promise.all([...running.values()].map((pass) => pass.done));
    },
    dispose() {
      disposed = true;
      orders.dispose();
      unsubscribe();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      queue.length = 0;
      for (const pass of running.values()) pass.controller.abort();
      if (saveTimer) save();
    },
  };
}
