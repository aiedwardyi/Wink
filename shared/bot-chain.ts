// A live bot handoff: the room's newest line is a bot's @ to another bot that is working on it.
// Host and joined PCs read it from their own copy of the log for the strip and pings.
import type { AskEnd } from "./ask-end.ts";
import { botLineResponders, roomResponders, roomTextParts, typedText, type RoomReplyTo } from "./room-routing.ts";
import { isVisitor } from "./visitors.ts";

/** The strip's count reads this far back. */
export const CHAIN_LINES = 100;

/** Older versions wrote this line once bots had gone on for 24 turns; nothing writes it now. Readers show it in their own language. */
export const BOTS_PAUSED_LINE = "Bots stopped messaging each other for now. Send any message to let them carry on.";

type Line = { author: { kind: string; id: string }; text: string; typed?: string; files?: readonly unknown[]; askEnd?: AskEnd };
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
  if (line.author.kind !== "bot") return roomResponders(typedText(line.typed ?? line.text), bots, { kind: "mentions" }, quote, undefined, people);
  return handoffTargets(line, bots, people);
}

/** Whether a later line of the turn that posted this tag has it again, as its answer does: that one starts the bot. */
export const tagsAgain = <L extends Line & { seq: number; replyToId?: string; turnRootId?: string; requestIds?: readonly string[] }>(line: L, later: readonly L[], botId: string, bots: readonly Bot[], people: readonly string[], find: (id: string) => L | null) =>
  !line.replyToId && later.some((next) => {
    const [asked, own] = [next.replyToId ?? next.requestIds?.[0], line.requestIds?.[0]];
    if (line.turnRootId && next.turnRootId && line.turnRootId !== next.turnRootId) return false;
    return asked && (own ? own === asked : (find(asked)?.seq ?? line.seq) < line.seq) && handoffTargets(next, bots, people).some((bot) => bot.id === botId);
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
