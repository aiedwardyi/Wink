// What a bot in a group hears about the others at work there, so it does not do the same work again.
import type { GroupPlan } from "../../shared/group-steps.ts";
import { oneLineName, roomWords } from "../../shared/room-routing.ts";
import { cutText, groupPlans, visibleText } from "../group-steps.ts";
import { attachmentLabels, inertMentions, replyExcerpt } from "../replies.ts";
import type { GroupTurn } from "../stopped-reply.ts";
import type { GroupRecord, Message } from "../store.ts";
import { roomEntry } from "./db.ts";
import { teamBotsWorking } from "./door-streams.ts";
import type { Waiting } from "./my-room-bots.ts";
import { teamBots } from "./team-bots.ts";

/** `key` tells this turn of the bot from its next one. No `job`: nothing to say about it. */
export interface AtWork { key: string; name: string; job?: string }
/** `idle`: bots that wait for a person or were stopped. */
interface Room { find(id: string): { id: string; text: string } | null; bots: ReadonlyArray<{ id: string; name: string }>; idle?: readonly string[] }
/** The room line a turn answers, and the bot that wrote it. */
interface Answers { id?: string; bot?: string }

const quoted = (text: string) => JSON.stringify(inertMentions(text));
const openStep = (plan: GroupPlan | undefined, now: (item: GroupPlan["plan"][number]) => boolean = () => true) => {
  const open = plan?.plan.filter((item) => (item.status === "active" || item.status === "pending") && now(item));
  const step = (open?.find((item) => item.status === "active") ?? open?.[0])?.step;
  return step && visibleText(step, 200);
};
const words = (text: string, bots: Room["bots"]) => visibleText(roomWords(attachmentLabels(text), bots), 2_000);

/** Bots at work on another PC, from what a room shows everyone in it. */
export function roomAtWork(working: ReadonlyArray<{ id: string; since: number; askId?: string }>, plans: readonly GroupPlan[], { find, bots, idle }: Room, mine: Answers): AtWork[] {
  return working.flatMap(({ id, since, askId }) => {
    const name = bots.find((bot) => bot.id === id)?.name;
    if (!name) return [];
    const ask = askId ? find(askId) : undefined;
    // an older PC names no line for its steps, and a goal saved alone gives old ones a new time
    const forAsk = (plan: GroupPlan) => plan.askId ? plan.askId === askId : plan.updatedAt >= since && plan.goalAt !== plan.updatedAt;
    // the same message asked both, so only a step tells them apart
    const job = id === mine.bot || idle?.includes(id) ? undefined
      : openStep(plans.find((plan) => plan.botId === id && forAsk(plan))) ?? (ask && ask.id !== mine.id ? words(ask.text, bots) : undefined);
    return [{ key: `${id} ${askId ?? since}`, name, job }];
  });
}

/** Every other bot at work in a group on this PC: its own bots by slot, then teammates' bots. */
export function groupAtWork(group: GroupRecord, threadId: string, mine: string | undefined, others: ReadonlyArray<{ botId: string; name: string; lineId?: string; idle?: boolean }>, row: (id: string) => Message | undefined): AtWork[] {
  const line = mine ? row(mine) : undefined;
  const plans = groupPlans(threadId);
  const roomId = group.hosted?.roomId;
  const working = roomId ? teamBotsWorking(roomId) : [];
  const bots = [...others.map(({ botId: id, name }) => ({ id, name })), ...(roomId && working.length ? teamBots(roomId) : [])];
  return [
    ...others.map(({ botId, name, lineId, idle }) => {
      const ask = lineId ? row(lineId) : undefined;
      const seen = ask?.kind === "text" && !ask.comm && (!roomId || ask.roomEntryId) ? ask.text : undefined;
      // bots on one line take turns or vote: neither is in the other's way
      const job = idle || lineId === mine || botId === line?.author?.id ? undefined
        : openStep(plans.find((plan) => plan.botId === botId), (item) => item.lineId === lineId) ?? (seen && words(seen, bots));
      return { key: `${botId} ${lineId}`, name, job };
    }),
    ...(roomId && working.length ? roomAtWork(working, plans, { find: (id) => roomEntry(roomId, id), bots }, { id: line?.roomEntryId, bot: line?.author?.kind === "bot" ? line.author.id : undefined }) : []),
  ];
}

const short = (job: string, limit: number) => {
  const text = replyExcerpt(job, Infinity);
  return text.length > limit ? `${cutText(text, limit - 1).trimEnd()}…` : text;
};
const jobs = (bots: readonly AtWork[], verb: string) => bots.map(({ name, job }, at) =>
  `${quoted(oneLineName(name))}${at ? "" : verb}: ${quoted(short(job!, at ? 25 : 40))}.`).join(" ");
const atWorkLine = (bots: readonly AtWork[]) =>
  `${jobs(bots, " is at work here on")} If your job includes that, leave it to them and say so in one short sentence, unless asked for your own version.`;
const startedLine = (bots: readonly AtWork[]) =>
  `${jobs(bots, " has started here since, on")} Still do everything you were asked for yourself; only a step nobody asked you for can be left to them.`;

// by the turn itself, so what it heard goes with it
type Turn = GroupTurn | Waiting;
const heard = new WeakMap<Turn, { met: Set<string>; again: boolean }>();
/** As a turn starts: these are at work before it, and anyone else starts after it. */
export const meetsAtWork = (turn: Turn, bots: readonly AtWork[]) => { heard.set(turn, { met: new Set(bots.map((bot) => bot.key)), again: false }); };
export function hearsAtWork(turn: Turn, bots: readonly AtWork[]): string {
  const known = bots.filter((bot) => bot.job && heard.get(turn)?.met.has(bot.key));
  return known.length ? atWorkLine(known) : "";
}
/** As it saves its plan: who started since, told once. */
export function hearsStarted(turn: Turn, bots: readonly AtWork[]): string {
  const told = heard.get(turn);
  const fresh = told && !told.again ? bots.filter((bot) => bot.job && !told.met.has(bot.key)) : [];
  if (!told || !fresh.length) return "";
  told.again = true;
  return startedLine(fresh);
}
