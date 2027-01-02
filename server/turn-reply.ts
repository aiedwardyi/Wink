// A collector waiting on one turn's reply. Bus subscribers each see every
// event, so the persistence guard dropping a stopped turn's late text does
// not stop it reaching a collector; each collector applies the same rule.
import type { RuntimeEvent } from "./contracts.ts";
import { isWakeCard } from "../shared/routine-run.ts";
import { isReply } from "../src/lib/shown-message.ts";
import { SHORT_VERSION_PREFIX } from "./replies.ts";
import type { Message, RowMark } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";

export type TurnReplyStep = { text: string; replace?: boolean } | "completed" | null;

export function ownTurnReply(stale: (threadId: string, turnId: string | undefined) => boolean) {
  let own: string | undefined;
  let final = false;
  const retained: string[] = [];
  // a failed start completes before dispatch returns the id to claim
  const ended = new Map<string, Extract<RuntimeEvent, { type: "turn.completed" }>>();
  return {
    claim(turnId: string | undefined) {
      own ??= turnId;
      return turnId && turnId === own ? ended.get(turnId) : undefined;
    },
    /** The same reply goes on in another turn. */
    next() {
      own = undefined;
    },
    fold(e: RuntimeEvent): TurnReplyStep {
      // the fold settles its own turn before collectors run, so completion
      // is matched by id, never by the stale rule
      if (e.type === "turn.completed") {
        if (!e.turnId || e.turnId === own) return "completed";
        if (!own) ended.set(e.turnId, e);
        return null;
      }
      if (stale(e.threadId, e.turnId)) return null;
      if (e.type === "turn.started") own ??= e.turnId;
      if (e.type !== "item.completed" || e.itemType !== "assistant_text" || e.beforeLine) return null;
      own ??= e.turnId;
      if (e.turnId && e.turnId !== own) return null;
      if (e.phase === "commentary" && final) return null;
      const text = e.summarized ? SHORT_VERSION_PREFIX + e.text : e.text;
      if (e.phase !== "commentary") retained.push(text);
      if (e.phase !== "final_answer" || final) return { text };
      final = true;
      return { text: retained.join("\n"), replace: true };
    },
  };
}

// the 50 most common English words, those of 3+ letters
const COMMON = new Set("the and that have for not with you this but his from they say her she will one all would there their what out about who get which".split(" "));
const words = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => /^\p{N}+$/u.test(word) || /[가-힣]/u.test(word) || (word.length >= 3 && !COMMON.has(word)));
// links, link or image targets, code, paths and file names
const KEPT = /https?:\/\/[^\s<>()\]]*[^\s<>()\].,;:!?'"]|\]\([^)\s]+\)|```[\s\S]*?```|`[^`\n]+`|(?:[A-Za-z]:)?[\w.~-]*(?:[\\/][\w.~-]+)+|\b[\w-]+\.[A-Za-z]\w{1,4}\b/g;

type Said = { id: string; itemId?: string; text: string; line?: string; joined?: boolean; source?: Message["replySource"]; substantial?: boolean; sentences?: string[]; stays?: boolean; beforeLine?: boolean; holds?: string[] };

// Only fold wording within a sentence. Case, punctuation and order can change the result.
function sentences(row: Said): string[] {
  if (row.sentences) return row.sentences;
  const text = row.text
    .replace(/^(?:(?:echo|recap|summary):|\*\*(?:done\.|results:?)\*\*)\s+/i, "")
    .replace(/(^|\s)\*\*([^*\n]+)\*\*(?=$|[\s,.:;!?])/g, "$1$2");
  return row.sentences = text.split(/\r?\n|(?<=[.!?])\s+/).map((line) => {
    const plain = line.trim()
      .replace(/^(?:I (?=\w+ed\b)|It (?=took\b))([a-z])/, (_, first: string) => first.toUpperCase())
      .replace(/^See (?=https?:\/\/)/, "")
      .replace(/(?<=\S)[.!]$/, "")
      .replace(/ has its /g, "'s ")
      .replace(/(\d)['’]s\b(?![^:[\]]*\.\w+\b)/g, "$1")
      .replace(/: (?=\w+(?:ed|built)\b)/g, " is ");
    // A filename may contain ordinary words and spaces.
    if (/\.\w+\b/.test(plain)) return plain;
    return plain
      .replace(/^The ([a-z])/, (_, first: string) => first.toUpperCase())
      .replace(/[ \t]+/g, " ")
      .replace(/\b(?:has|have) been\b/g, "was")
      .replace(/\b(?:has|have) (?=\w+ed\b|sent\b)/g, "")
      .replace(/\bmost recent\b/g, "latest")
      .replace(/\beach\b/g, "every")
      .replace(/\bfollowing (?=the \w+ (?:update|patch)\b)/g, "after ")
      .replace(/\bnow available\b/g, "available")
      .replace(/\bentire\b/g, "whole")
      .replace(/\bis ready for\b/g, "for")
      .replace(/\blisten to\b/g, "hear")
      .replace(/\b(?:everything|both) passed\b/g, "all passed")
      .replace(/, (?=and\b)/g, " ")
      .replace(/,? at (?=\d+:\d+)/g, " ")
      .replace(/\((\d+:\d+(?: and \d+:\d+)*)\)/g, "$1")
      .replace(/([가-힣][했였었았])(?:습니다|어요)$/u, "$1다");
  }).filter(Boolean);
}

function repeatsOpening(text: string, earlier: string): boolean {
  const first = earlier.trimEnd();
  if (!first || !text.startsWith(first)) return false;
  const rest = text.slice(first.length);
  return !rest.trim() || /^\r?\n/.test(rest) || /[.!?。！？]$/u.test(first) && /^[ \t]/.test(rest);
}

const isAnswer = (source: Said["source"]) => source === "answer" || source === "final_answer";

/** Keep headings with their results. Links and timings may move to the end. */
function restates(later: Said, earlier: Said): boolean {
  if (!earlier.joined && earlier.text.trim() && later.text.trim() === earlier.text.trim()) return true;
  if (!earlier.joined && (!later.source || isAnswer(later.source)) && repeatsOpening(later.text, earlier.text)) return true;
  if (!(earlier.substantial ??= new Set(words(earlier.text)).size >= 8)) return false;
  if (later.text.replace(/^Done\.\s+/, "") === earlier.text || (earlier.text.endsWith("\n") && later.text.startsWith(earlier.text))) return true;
  const after = sentences(later);
  const before = sentences(earlier);
  // A preface can deny or quote the entire earlier answer.
  let start = 0;
  for (const sentence of before) {
    if (after[start] !== sentence) {
      if (!start) return false;
      if (!/^(?:https?:\/\/|Took \d)/.test(sentence) || after[start + 1] !== sentence) return false;
      if (!/^Your [a-z ]+ (?:is|are) (?:in|on) your [a-z]+$/.test(after[start] ?? "")) return false;
      start++;
    }
    start++;
  }
  for (const quote of earlier.text.match(/"[^"\n]+"|(?<!\w)'[^'\n]+'|“[^”\n]+”|‘[^’\n]+’|「[^」\n]+」/g) ?? []) {
    if (!later.text.includes(quote)) return false;
  }
  const parts = earlier.text.match(KEPT);
  if (!parts) return true;
  const kept = new Set(later.text.match(KEPT));
  return parts.every((part) => kept.has(part));
}

const said = (text: string, id = ""): Said => ({ id, text });

const quickReplies = new WeakMap<object, Map<string, Said>>();

export function quickReplyTaken(threadId: string, ask: Message, answer: Message) {
  const run = turnRegistry.run(threadId) ?? ask;
  return () => {
    const replies = quickReplies.get(run) ?? new Map<string, Said>();
    replies.set(ask.id, said(answer.text ?? "", answer.id));
    quickReplies.set(run, replies);
  };
}

/** The texts no later one restates. */
export function unrestated(texts: string[]): string[] {
  const rows = texts.map((text) => said(text));
  return texts.filter((_, i) => !rows.slice(i + 1).some((later) => restates(later, rows[i]!)));
}

/** Per thread, what the turn said: a text a later one restates is hidden at its end, one a line cut as soon as a later one begins with it.
 * Once a line joined the turn, the same short text twice can answer two lines: only a working note goes behind the answer right after it. */
export function turnSummaries(hide: (threadId: string, ids: string[], completed?: boolean) => void) {
  const turns = new Map<string, { turnId?: string; said: Said[]; repeated?: Set<string> }>();
  return {
    /** `stays` for a row no restatement hides, or is hidden by. A `message` with pictures or files is hidden only by one that shows them all. */
    note(threadId: string, turnId: string | undefined, messageId: string, text: string, stays?: boolean, message?: Message, line?: Pick<Message, "id" | "steered">, itemId?: string) {
      let turn = turns.get(threadId);
      if (!turn || (turn.turnId && turnId && turn.turnId !== turnId)) turns.set(threadId, (turn = { turnId, said: [] }));
      turn.turnId ??= turnId;
      const begun = turn.said.filter((row) => row.beforeLine && text.startsWith(row.text.trimEnd()));
      for (const row of begun) hide(threadId, [row.id], itemId !== undefined && row.itemId === itemId);
      turn.said = turn.said.filter((row) => !begun.includes(row));
      const prior = turn.said.at(-1);
      const source = message?.replySource;
      const question = message?.replyToId ?? line?.id;
      if (prior?.source === "commentary" && source === "final_answer" && message?.parentId === prior.id) prior.joined = false;
      if (!stays && line && question && isAnswer(source)) {
        const quick = quickReplies.get(turnRegistry.run(threadId) ?? line)?.get(question);
        if (quick && repeatsOpening(text, quick.text)) (turn.repeated ??= new Set()).add(quick.id);
      }
      if (text) turn.said.push({ ...said(text, messageId), itemId, line: question, joined: line?.steered, source, stays, beforeLine: message?.beforeLine, holds: [...Object.entries(message?.pictures ?? {}).map((shown) => shown.join("\n")), ...(message?.roomFiles ?? []).map((file) => file.sha256 ?? file.id)] });
    },
    settle(threadId: string, turnId: string | undefined): void {
      const turn = turns.get(threadId);
      if (!turn || (turn.turnId && turnId && turn.turnId !== turnId)) return;
      turns.delete(threadId);
      const restated = turn.said.filter((row, i) => !row.stays && turn.said.slice(i + 1).some((later) => !later.stays && row.line === later.line && row.holds?.every((held) => later.holds?.includes(held)) && restates(later, row)));
      if (restated.length || turn.repeated) hide(threadId, [...restated.map((row) => row.id), ...(turn.repeated ?? [])]);
    },
  };
}

/** Rows that bring their own mark, or that somebody else wrote while the turn ran. */
function notTheTurns(message: Message, botId?: string): boolean {
  return Boolean(message.posted || message.routineRun || message.roomEcho || message.takenHome || message.noteType === "visitor" || message.comm?.mailKey || message.comm?.peer === "from"
    || (botId && message.from && message.from.botId !== botId));
}

/** Whether a turn left the person something to see. Failed steps and unshown screen frames show only with Work Steps on. */
export function turnAddedMessage(messages: readonly Message[], start: number, workSteps = false, botId?: string): boolean {
  return messages.slice(start).some((message) => {
    if (message.role !== "bot" || message.summarized || message.kind === "compaction" || message.quick || isWakeCard(message)) return false;
    if (message.kind === "launch" || notTheTurns(message, botId)) return false;
    if (message.kind === "note" && (message.workerSessionId || message.workerPermission || message.text?.startsWith("[pane "))) return false;
    if (message.kind === "activity") {
      return Boolean(message.comm || (workSteps && message.tool?.ok === false) || message.tool?.name.startsWith("error:"));
    }
    if (message.kind === "text") return isReply(message);
    // a card the person has answered is nothing new
    if (message.kind === "options") return Boolean(message.card && !message.card.answered && !message.card.dismissed);
    if (message.kind === "connector") return Boolean(message.connector && message.connector.status !== "connected" && !message.connector.dismissed && !message.connector.resumed);
    if (message.kind === "secret") return Boolean(message.secret && !message.secret.provided && !message.secret.dismissed && !message.secret.resumed && !message.secret.retired);
    if (message.kind === "screen") return (message.shown || workSteps) && Boolean(message.image || message.png || message.hasImage || message.roomFiles?.some((file) => !file.deleted && file.type.startsWith("image/")));
    return true;
  });
}

export function turnUnread(workSteps: () => boolean = () => false) {
  const turns = new Map<string, { turnId?: string; start: RowMark }>();
  return {
    start(threadId: string, turnId: string | undefined, start: RowMark) {
      const turn = turns.get(threadId);
      if (turn && turn.turnId === turnId) return;
      turns.set(threadId, { turnId, start });
    },
    settle(threadId: string, turnId: string | undefined, since: (start: RowMark) => readonly Message[], botId?: string): boolean {
      const turn = turns.get(threadId);
      if (!turn || (turn.turnId && turnId && turn.turnId !== turnId)) return false;
      turns.delete(threadId);
      return turnAddedMessage(since(turn.start), 0, workSteps(), botId);
    },
    forget(threadId: string) {
      turns.delete(threadId);
    },
  };
}
