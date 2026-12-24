// Each bot in a group has its own line: a turn waits for that bot's earlier turns, never for another bot's.
// The first turn takes the group's main chat, and a bot that starts beside it answers in a reply slot.
import type { GroupTurn } from "../stopped-reply.ts";
import type { BotRecord, GroupRecord, Message } from "../store.ts";
import { groupAtWork, hearsAtWork, hearsStarted, meetsAtWork } from "./at-work.ts";
import type { RoomReplies, RoomReply } from "./question-replies.ts";

export type OwnLine = { before?: Promise<void>; release: () => void };
type Round = { before?: Promise<void>; done: () => void };
type Place = { reply?: RoomReply; leave: () => void };
/** One turn's place in a bot's line, behind the one before it. */
type Spot = { prior?: Spot; tail: Promise<void>; released: boolean };
/** `over`: set once a turn is on the place, and settles when that turn is. */
type Kept = Map<string, OwnLine & { first: () => boolean; over?: Promise<void> }>;

/** The nearest turn from here back that is not over. */
function ahead(spot?: Spot) {
  while (spot?.released) spot = spot.prior;
  return spot;
}

// Why no two messages can wait for each other: every place is given out once, in the order the messages came, and a turn
// waits only for places given out before its own, its bot's earlier ones and its message's earlier bots. A bot brought in
// early by a tag starts only when nothing is ahead of it, and its own step later follows that turn: it never queues again
// behind a newer message while its own message waits for it.
export function createOwnLines(deps: {
  group: (groupId: string) => GroupRecord | null | undefined;
  /** Everything outstanding in each group. A bot⇄bot channel still waits for all of it. */
  queues: Map<string, Promise<void>>;
  replies: RoomReplies;
  /** An engine still holds this chat, also after a Stop. */
  live: (threadId: string) => boolean;
  /** Who speaks on this chat or slot. */
  speaker: (slot: string) => { botId: string; name: string } | undefined;
  folder: (slot: string) => string | undefined;
  turn: (slot: string) => GroupTurn | undefined;
  row: (threadId: string, id: string) => Message | undefined;
  /** The questions and approvals of this chat that wait for a person. */
  waiting?: (threadId: string) => readonly Message[];
  closed: (run: RoomReply) => void;
}) {
  const lines = new Map<string, Spot>();
  const mains = new Set<string>();
  const rounds = new Map<string, { tail: Promise<void>; kept: Kept }>();
  // the places a message keeps for its bots until their turn in it comes, by the message's chain
  const kept = new WeakMap<Set<string>, Kept>();
  // how many lines each bot's latest turn in a chat began with, and the message it was for
  const begun = new Map<string, { rows: number; chain: unknown }>();
  let handed: { key: string; line: OwnLine } | undefined;
  const keyOf = (groupId: string, botId: string) => `${groupId}\0${botId}`;
  const free = (groupId: string, botId: string, chain?: Set<string>) => {
    const key = keyOf(groupId, botId);
    const place = chain && kept.get(chain)?.get(key);
    return place && !place.over ? place.first() : !lines.has(key);
  };
  const join = (key: string) => {
    const prior = lines.get(key);
    let open!: () => void;
    const held = new Promise<void>((resolve) => { open = resolve; });
    const spot: Spot = { prior, tail: prior ? prior.tail.then(() => held) : held, released: false };
    lines.set(key, spot);
    return { before: prior?.tail, first: () => !ahead(prior), release: () => {
      spot.released = true;
      if (lines.get(key) === spot) {
        const left = ahead(prior);
        if (left) lines.set(key, left);
        else lines.delete(key);
      }
      open();
      // a question to several bots may wait for this place, also when no turn took it
      deps.replies.wake();
    } };
  };

  return {
    /** No earlier turn of this bot is left, for `chain` also when its message keeps the bot's place. */
    free,
    /** A bot this message still waits for behind an earlier turn: it reads a tag when its own step starts. */
    waits: (groupId: string, botId: string, chain: Set<string>) => kept.get(chain)?.get(keyOf(groupId, botId))?.first() === false,
    begin(threadId: string, botId: string, rows: number, chain: unknown) {
      begun.set(keyOf(threadId, botId), { rows, chain });
    },
    /** Whether the bot's latest turn began with this line in view; undefined when there was none, or it had another message's work to do. */
    saw(threadId: string, botId: string, row: number, chain: unknown): boolean | undefined {
      const last = begun.get(keyOf(threadId, botId));
      return !last || (row < last.rows && last.chain !== chain) ? undefined : row < last.rows;
    },
    /** A place in the bot's line, the one its message keeps if there is one; `before` settles when its earlier turns are over. `over`: when this turn is. */
    take(groupId: string, botId: string, chain?: Set<string>, over = Promise.resolve()): OwnLine {
      const key = keyOf(groupId, botId);
      if (handed?.key === key) {
        const { line } = handed;
        handed = undefined;
        return { release: line.release };
      }
      if (deps.group(groupId)?.dm) return { release: () => {} };
      const place = chain && kept.get(chain)?.get(key);
      if (!place) return join(key);
      // a tag brought the bot in on this place: follow that turn, and hold up no newer message
      if (place.over) return { before: place.over, release: lines.has(key) ? () => {} : join(key).release };
      place.over = over;
      return { before: place.first() ? undefined : place.before, release: place.release };
    },
    /** A message keeps a place for each of its bots, so a later line for one that still waits its turn comes after it. */
    keep(groupId: string, botIds: readonly string[], chain: Set<string>) {
      if (deps.group(groupId)?.dm) return;
      kept.set(chain, new Map(botIds.map((botId) => [keyOf(groupId, botId), join(keyOf(groupId, botId))])));
    },
    /** The bot answered its message without a turn: its next line starts now, not when the message is over. */
    leave(groupId: string, botId: string, chain: Set<string>) {
      const key = keyOf(groupId, botId);
      const place = kept.get(chain)?.get(key);
      if (!place || place.over) return;
      place.release();
      kept.get(chain)!.delete(key);
    },
    /** The message is over: gives back the places no turn took. */
    drop(chain: Set<string>) {
      for (const place of kept.get(chain)?.values() ?? []) place.release();
      kept.delete(chain);
    },
    /** Starts a turn that already holds its place, so nothing slips in between. */
    hand<T>(groupId: string, botId: string, line: OwnLine, start: () => T): T {
      handed = { key: keyOf(groupId, botId), line };
      try {
        return start();
      } finally {
        handed = undefined;
      }
    },
    /** A teammate's message to several bots comes as one ask each, and they too answer in order, also behind one still in an earlier turn. */
    round(groupId: string, botId: string, message: string, chain = new Set<string>()): Round {
      const key = keyOf(groupId, message);
      const prior = rounds.get(key);
      let done!: () => void;
      const held = new Promise<void>((resolve) => { done = resolve; });
      const round = { tail: prior ? prior.tail.then(() => held) : held, kept: prior?.kept ?? new Map() };
      rounds.set(key, round);
      // shared by the message's bots: one that tags the next brings it in on the place kept here
      kept.set(chain, round.kept);
      if (!deps.group(groupId)?.dm) round.kept.set(keyOf(groupId, botId), join(keyOf(groupId, botId)));
      return { before: prior?.tail, done: () => {
        if (rounds.get(key) === round) rounds.delete(key);
        done();
      } };
    },
    /** What a run waits for before it may look at the group: nothing, or the whole channel for a bot⇄bot one. */
    before: (groupId: string) => (deps.group(groupId)?.dm ? deps.queues.get(groupId) : undefined) ?? Promise.resolve(),
    track(groupId: string, run: Promise<void>) {
      const outstanding = deps.queues.get(groupId);
      deps.queues.set(groupId, outstanding ? Promise.all([outstanding, run]).then(() => {}) : run);
    },
    /** Where a turn speaks: the main chat when it is free (no reply), else a slot of its own. */
    place(group: GroupRecord, threadId: string, bot: BotRecord): Place {
      if (group.dm || (!mains.has(threadId) && !deps.live(threadId))) {
        mains.add(threadId);
        let held = true;
        return { leave: () => {
          if (held) mains.delete(threadId);
          held = false;
        } };
      }
      const reply = deps.replies.open(group, threadId, bot);
      let open = true;
      return { reply, leave: () => {
        if (open) deps.replies.close(reply, deps.closed).catch((error) => console.error("Room reply did not close", error));
        open = false;
      } };
    },
    /** Only for the bots a final answer tags: they answer in order, and one still in an earlier turn is set aside for after it: two answers that tag into each other's messages would wait for good. */
    async inOrder<T extends { id: string }>(groupId: string, bots: readonly T[], run: (bot: T) => Promise<boolean>, later: (bot: T) => void, chain?: Set<string>): Promise<boolean> {
      const aside = new Set(bots.filter((bot) => !free(groupId, bot.id, chain)));
      aside.forEach(later);
      for (const bot of bots) {
        if (aside.has(bot)) continue;
        if (!free(groupId, bot.id, chain)) later(bot);
        else if (!(await run(bot))) return false;
      }
      return true;
    },
    /** The bot a group frame names as working: the main chat's, else the first slot's. */
    busy: (threadId: string): string | null =>
      deps.speaker(threadId)?.botId ?? deps.replies.active(threadId)[0]?.bot.id ?? null,
    /** The slots of every other bot at work in this chat. */
    others(threadId: string, botId: string) {
      return [threadId, ...deps.replies.active(threadId).map((run) => run.slot)].flatMap((slot) => {
        const speaker = deps.speaker(slot);
        return speaker && speaker.botId !== botId ? [{ slot, botId: speaker.botId, name: speaker.name }] : [];
      });
    },
    /** Names of the other bots at work in the same folder. */
    sharing(threadId: string, botId: string, folder: string | undefined): string[] {
      return folder ? this.others(threadId, botId).flatMap(({ slot, name }) => (deps.folder(slot) === folder ? [name] : [])) : [];
    },
    atWork(group: GroupRecord, threadId: string, turn: GroupTurn) {
      const running = this.others(threadId, turn.from.botId);
      const waiting = running.length ? deps.waiting?.(threadId) : undefined;
      const others = running.map(({ slot, ...bot }) => {
        const { turnLineId: lineId, stopped } = deps.turn(slot) ?? {};
        return { ...bot, lineId, idle: stopped || waiting?.some((ask) => ask.from?.botId === bot.botId && ask.turnLineId === lineId) };
      });
      return group.dm ? [] : groupAtWork(group, threadId, turn.turnLineId, others, (id) => deps.row(threadId, id));
    },
    /** As a turn starts, before it counts as at work itself. */
    meets(group: GroupRecord, threadId: string, turn: GroupTurn) { meetsAtWork(turn, this.atWork(group, threadId, turn)); },
    hears(group: GroupRecord, threadId: string, turn: GroupTurn) { return hearsAtWork(turn, this.atWork(group, threadId, turn)); },
    startedSince(threadId: string, botId: string, group?: GroupRecord | null): string {
      const turn = deps.turn(deps.replies.slot(threadId, botId));
      return group && turn?.from.botId === botId ? hearsStarted(turn, this.atWork(group, threadId, turn)) : "";
    },
  };
}
