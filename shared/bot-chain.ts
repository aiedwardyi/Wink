// A live bot handoff: the room's newest line is a bot's @ to another bot that is working on it.
// Host and joined PCs read it from their own copy of the log for the strip and pings.
import type { AskEnd } from "./ask-end.ts";
import { botLineResponders, roomResponders, roomTextParts, tagWords, typedText, type RoomReplyTo } from "./room-routing.ts";
import { isVisitor } from "./visitors.ts";

/** The strip's count reads this far back. */
export const CHAIN_LINES = 100;

/** Older versions wrote this line once bots had gone on for 24 turns; nothing writes it now. Readers show it in their own language. */
export const BOTS_PAUSED_LINE = "Bots stopped messaging each other for now. Send any message to let them carry on.";

type Line = { author: { kind: string; id: string }; text: string; typed?: string; responderIds?: readonly string[]; files?: readonly unknown[]; askEnd?: AskEnd };
type Bot = { id: string; name: string };

export const handoffTargets = <T extends Bot>(line: Line, bots: readonly T[], people: readonly string[]): T[] =>
  line.author.kind === "bot" && !line.files?.length && !line.askEnd ? botLineResponders(line.typed ?? line.text, bots, people, line.author.id) : [];

/** A bot's answer as the lines the room takes. When it takes several, the last names the bots the whole answer tags in `typed`, and an empty `typed` says more follows: one tag starts a bot once, and a cut makes none. An `untagged` answer names none: it failed or was stopped. */
export function answerLines(text: string, author: { kind: string; id: string }, roster: () => [bots: readonly Bot[], people: readonly string[]], untagged = false, handoff = text): { text: string; typed?: string }[] {
  const parts = roomTextParts(text);
  if (parts.length < 2 && !untagged && handoff === text) return parts.map((part) => ({ text: part }));
  const typed = `@${untagged ? "" : handoffTargets({ author, text: handoff }, ...roster()).map((bot) => bot.name).join(" @")}`;
  return parts.map((part, at) => ({ text: part, typed: at < parts.length - 1 ? "" : typed }));
}

/** The lines of a bot's answer up to this one, which hold what it says and links. */
export function answerParts<L extends Line>(line: L, before: () => readonly L[]): L[] {
  if (line.typed === undefined) return [line];
  const own = before().filter((each) => each.author.id === line.author.id);
  return [...own.slice(own.findLastIndex((each) => each.typed !== "") + 1), line];
}

/** The bots a room line wakes: a person's by its @s or the bot it replies to, a bot's by its @s, a guest's none. */
export function lineWakes<T extends Bot & { hidden?: boolean; owner?: string }>(line: Line, quote: RoomReplyTo | null, bots: readonly T[], people: readonly string[]): T[] {
  if (isVisitor(line.author)) return [];
  if (line.author.kind !== "bot" && line.responderIds) {
    const live = new Map(bots.filter((bot) => !bot.hidden).map((bot) => [bot.id, bot]));
    return [...new Set(line.responderIds)].flatMap((id) => live.get(id) ?? []);
  }
  if (line.author.kind !== "bot") return roomResponders(typedText(line.typed ?? line.text), bots, { kind: "mentions" }, quote, undefined, people);
  return handoffTargets(line, bots, people);
}

type TagLine = Line & { seq: number; replyToId?: string; turnRootId?: string; requestIds?: readonly string[] };
type ActiveRun = "queued" | { head: number };
export type HandoffRun = ActiveRun | "interrupted" | { resumed: ActiveRun | undefined } | "done";
const resumed = (state: HandoffRun) => typeof state === "object" && "resumed" in state;
type Handoff = { state: "waiting"; legacy: () => boolean } | { state: HandoffRun; parts: readonly TagLine[] };
const source = (line: TagLine) => line.replyToId ?? line.turnRootId ?? line.requestIds?.[0];

/** A waiting post goes into the answer's prompt. Once work began, only a repeat or the rest of that answer is covered. */
function sameHandoff(line: TagLine, next: TagLine, botId: string, bots: readonly Bot[], people: readonly string[], work: Handoff): boolean {
  if (line.author.id !== next.author.id) return false;
  const from = source(line);
  if (from ? from !== source(next) : work.state !== "waiting" || !work.legacy()) return false;
  if (!line.replyToId && !next.replyToId && line.requestIds?.[0] && next.requestIds?.[0] && line.requestIds[0] !== next.requestIds[0]) return false;
  if (work.state === "waiting") return true;
  const split = !line.replyToId && work.parts.length > 1;
  if (work.state === "done" && !split) return false;
  const active = resumed(work.state) ? work.state.resumed : work.state;
  if (split && (active === "queued" || (typeof active === "object" && active.head >= work.parts[0]!.seq))) return true;
  const text = work.parts.map((part) => part.text).join("\n").normalize("NFC");
  const after = tagWords(text, botId, bots, people);
  if (split) {
    // An older host can lose the working update and deliver the tag at both ends after the draft ran.
    const cut = text.length - next.text.normalize("NFC").length;
    if (after.some((tag) => tag.at < cut) && after.some((tag) => tag.at >= cut)) return true;
  }
  if (work.state === "done") return false;
  const before = tagWords(line.text, botId, bots, people);
  return before.length > 0 && before.length === after.length && before.every((tag, at) => {
    const words = after[at]!.words;
    if (tag.words === words) return true;
    if (!resumed(work.state)) return false;
    // The answer can put another sentence or a second tag after the original request.
    const task = tag.words.replace(/[,，]$/u, "");
    return words.startsWith(task) && /^(?:$|[,.!?，。！？](?:\s|$))/u.test(words.slice(task.length));
  });
}

export function tookHandoff<L extends TagLine>(answer: L, lines: readonly L[], botId: string, bots: readonly Bot[], people: readonly string[], taken: (line: L) => HandoffRun | undefined): boolean {
  const before = lines.filter((line) => line.seq < answer.seq && !line.files?.length && source(line) === answer.replyToId);
  const parts = answerParts(answer, () => before);
  const last = before.findLastIndex((line) => line.replyToId && line.typed !== "");
  return before.some((line, at) => {
    const state = line.typed !== "" && taken(line);
    if (!state || state === "interrupted" || ((state === "done" || resumed(state)) && at <= last)) return false;
    return sameHandoff(line, answer, botId, bots, people, { state, parts });
  });
}

/** A later tag that will carry this post when the bot starts. Older posts can lack the line they came from. */
export const tagsAgain = <L extends TagLine>(line: L, later: readonly L[], botId: string, bots: readonly Bot[], people: readonly string[], find: (id: string) => L | null, early = false) =>
  !line.replyToId && later.some((next) => {
    const asked = next.replyToId ?? next.requestIds?.[0];
    const legacy = () => early || Boolean(asked && (find(asked)?.seq ?? line.seq) < line.seq);
    return sameHandoff(line, next, botId, bots, people, { state: "waiting", legacy }) && handoffTargets(next, bots, people).some((bot) => bot.id === botId);
  });

export const handsOff = (line: Line, bots: readonly Bot[], people: readonly string[]) =>
  handoffTargets(line, bots, people).length > 0;

/** A handoff to a bot this PC can't see working counts this long after its line. */
export const CHAIN_PENDING_MS = 2 * 60_000;

/** What this PC knows: `working` is null for a bot it can't see; lines before `since` (this run's start) are no longer pending. */
export type ChainSeen = { working?(botId: string): boolean | null; since?: number; now?: number };

/** Bot lines since a person or the host last spoke, while the newest hands off to a bot that is working or still pending; 0 otherwise. */
export function botChain(lines: readonly (Line & { at: number })[], bots: readonly Bot[], people: readonly string[], seen: ChainSeen = {}): number {
  const last = lines.at(-1);
  const to = last ? handoffTargets(last, bots, people) : [];
  if (!last || !to.length) return 0;
  const pending = last.at >= (seen.since ?? 0) && (seen.now ?? Date.now()) - last.at < CHAIN_PENDING_MS;
  if (!to.some((bot) => seen.working?.(bot.id) ?? pending)) return 0;
  let turn = 0;
  while (turn < lines.length && lines[lines.length - 1 - turn]!.author.kind === "bot") turn++;
  return turn;
}

/** Per room, the republish due when its pending handoff lapses. */
export type ChainLapses = Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>;

/** Republishes the room once the handoff line at `lineAt` stops pending, so its strip clears. */
export function republishWhenLapsed(lapses: ChainLapses, roomId: string, lineAt: number, republish: () => void): void {
  const at = lineAt + CHAIN_PENDING_MS;
  const now = Date.now();
  if (at <= now || lapses.get(roomId)?.at === at) return;
  clearTimeout(lapses.get(roomId)?.timer);
  const timer = setTimeout(() => {
    lapses.delete(roomId);
    republish();
  }, at - now);
  timer.unref?.();
  lapses.set(roomId, { at, timer });
}
