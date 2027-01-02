import { isSentByPerson } from "../shared/open-question.ts";
import { ownTyping } from "../shared/room-routing.ts";
import type { ProviderAdapter } from "./contracts.ts";
import type { PeerForumContext } from "./rooms/guards.ts";
import type { RoutineAsks } from "./routine-requests.ts";
import type { Message } from "./store.ts";

type Line = Pick<Message, "text" | "pasted" | "replyToId" | "repliedTo">;

/** What lets a turn make a routine with no Confirm: a person's own typing in it, no line it replies to and no other text beside that. */
export const onlyTyped = (lines: readonly (Line | null | undefined)[], beside: readonly (string | null | undefined)[] = []) => !beside.some(Boolean) && lines.every((line) => line && !line.replyToId && !line.repliedTo && ownTyping(line));

/** A group's lines since the bot's last answer there, and those it never read because they came while it worked on that: a guest's, a post, an answer given side by side. Null for each the person did not send. */
export function unreadLines(botId: string, rows: readonly Message[]): (Message | null)[] {
  const own = rows.findLastIndex((row) => row.from?.botId === botId && row.kind === "text" && row.turnLineId);
  const asked = rows.findIndex((row) => row.id === rows[own]?.turnLineId);
  return rows.flatMap((row, at) => {
    if (at <= asked || (row.from ? row.from.botId === botId : row.kind !== "text")) return [];
    if (isSentByPerson(row)) return at > own ? [row] : [];
    return at > own || !row.turnLineId || row.roomReplyId ? [null] : [];
  });
}

export interface LiveTurn {
  botId: string;
  threadId: string;
  owner: "user" | "peer" | "room";
  /** Set by the chat that dispatched this turn. Missing means nobody is known to be watching. */
  attended?: boolean;
  depth: number;
  rootId: string | null;
  nowWatch: { id: string; reply(senderId: string, text: string): boolean; settle(resume: () => void): boolean }[];
  docFix?: string;
  /** A typed user turn with the terminal mounted: a big plan saved in it gets the helper hint. */
  helperHint?: boolean;
  reportNote?: (text: string) => string;
  recall?: (text: string) => { notes: string[]; accepted(): void };
  /** The per-turn rule opened import_memory saving when it was dispatched. */
  importMemory?: boolean;
  turnLineId?: string;
  /** Answers another bot, and traces back to a guest, a webhook or a read-only ask. */
  limited?: boolean;
  /** Traces back to a webhook, so files its lines link stay on this PC. */
  unshared?: boolean;
  /** Only this PC's owner is behind it: their own words, alarm or routine, or a helper such a turn started. */
  asOwner?: boolean;
  /** `onlyTyped` for all it holds so far. */
  typed?: boolean;
  keepGoingWake?: boolean;
  /** The routine cards made for its newest line. */
  routineAsks?: RoutineAsks;
  /** `over` settles once the turn and the tags in its last words are done: a tag it posts on the way waits for that. */
  roomMentionChain?: { spoken: Set<string>; readOnly: boolean; chainAsk?: import("./steer-queue.ts").ChainAsk; over?: Promise<void>; tagged?: ReadonlySet<string> };
  /** Forum privacy scope carried onto this peer turn; ends with the turn. */
  peerForum?: PeerForumContext;
}

type TurnStart = Omit<LiveTurn, "nowWatch" | "rootId"> & { rootId?: string | null };

export class TurnRegistry {
  private readonly turns = new Map<string, LiveTurn>();
  private readonly threads = new Map<string, string>();
  private readonly starting = new Map<string, Omit<LiveTurn, "nowWatch">>();
  /** One object per turn, the same before and after its engine named it. */
  private readonly runs = new WeakMap<object, object>();
  private readonly adapters = new WeakMap<object, Pick<ProviderAdapter, "capabilities" | "steer">>();
  private readonly offers = new WeakMap<object, { pending: number; typed?: boolean; asOwner?: boolean }>();

  prepare(turn: TurnStart, slot = turn.threadId) {
    const pending = { ...turn, rootId: turn.rootId ?? null };
    this.runs.set(pending, {});
    this.starting.set(slot, pending);
    return pending;
  }

  started(turnId: string, threadId: string): void {
    const turn = this.starting.get(threadId);
    if (turn) {
      this.starting.delete(threadId);
      this.start(turnId, turn, threadId);
    }
  }

  cancel(threadId: string, expected?: TurnStart): void {
    if (expected && this.starting.get(threadId) !== expected) return;
    this.starting.delete(threadId);
  }

  start(turnId: string, turn: TurnStart, slot = turn.threadId): void {
    const previous = this.threads.get(slot);
    if (previous) this.settle(previous);
    if (this.turns.has(turnId)) this.settle(turnId);
    const live = { ...turn, rootId: turn.rootId ?? null, nowWatch: [], routineAsks: new Map() };
    this.runs.set(live, this.runs.get(turn) ?? {});
    this.turns.set(turnId, live);
    this.threads.set(slot, turnId);
  }

  /** Stop only covers senders already running in that moment. */
  liveAtStop(threadId: string) {
    return new WeakSet([...this.turns.values()].filter(turn => turn.threadId === threadId));
  }

  get(turnId: string): LiveTurn | undefined {
    return this.turns.get(turnId);
  }

  pending(threadId: string, botId?: string): Omit<LiveTurn, "nowWatch"> | undefined {
    const turn = this.starting.get(threadId);
    if (turn && (!botId || turn.botId === botId)) return turn;
  }

  current(threadId: string, botId?: string): { turnId: string } & LiveTurn | undefined {
    const turnId = this.threads.get(threadId);
    const turn = turnId ? this.turns.get(turnId) : undefined;
    if (turnId && turn && (!botId || turn.botId === botId)) return { turnId, ...turn };
    if (botId) {
      for (const [id, member] of this.turns) {
        if (member.threadId === threadId && member.botId === botId) return { turnId: id, ...member };
      }
    }
  }

  /** The turn a line sent to that slot now joins. */
  run(slot: string): object | undefined {
    const turn = this.turns.get(this.threads.get(slot) ?? "") ?? this.starting.get(slot);
    return turn && this.runs.get(turn);
  }

  bindAdapter(slot: string, adapter: Pick<ProviderAdapter, "capabilities" | "steer">): void {
    const pending = this.starting.get(slot);
    if (pending) this.adapters.set(this.runs.get(pending)!, adapter);
  }

  adapter(turnId: string) {
    const turn = this.turns.get(turnId);
    return turn && this.adapters.get(this.runs.get(turn)!);
  }

  /** A pending write can already act. Restore the old scope only if every offer was refused. */
  offer(turnId: string) {
    const turn = this.turns.get(turnId)!;
    const scope = this.offers.get(turn) ?? { pending: 0, typed: turn.typed, asOwner: turn.asOwner };
    this.offers.set(turn, scope);
    scope.pending++;
    turn.typed = false;
    turn.asOwner = undefined;
    return (taken: boolean) => {
      if (this.offers.get(turn) !== scope) return;
      if (!taken && --scope.pending) return;
      if (!taken) {
        turn.typed = scope.typed;
        turn.asOwner = scope.asOwner;
      }
      this.offers.delete(turn);
    };
  }

  adoptRoot(threadId: string, rootId: string): void {
    const starting = this.starting.get(threadId);
    if (starting) starting.rootId = rootId;
    const turnId = this.threads.get(threadId);
    const turn = turnId ? this.turns.get(turnId) : undefined;
    if (turn) turn.rootId = rootId;
  }

  steerNotes(slot: string, text: string, human: boolean) {
    const turn = this.turns.get(this.threads.get(slot) ?? "") ?? this.starting.get(slot);
    const note = human && turn?.reportNote?.(text);
    const recall = turn?.recall?.(text);
    return { notes: [...(note ? [note] : []), ...(recall?.notes ?? [])], accepted: recall?.accepted };
  }

  /** Before a person's line, or a note without one, goes into the running turn: its bot can act on it before anything says it was read. */
  joins(slot: string, line?: Line, beside?: readonly string[]): void {
    const turn = this.turns.get(this.threads.get(slot) ?? "") ?? this.starting.get(slot);
    if (!turn) return;
    if (line) turn.routineAsks?.clear();
    if (!onlyTyped([line], beside)) {
      turn.typed = false;
      const scope = this.offers.get(turn);
      if (scope) scope.typed = false;
    }
  }

  /** Something that isn't the owner's joined the running turn. */
  dropOwner(slot: string): void {
    const turn = this.turns.get(this.threads.get(slot) ?? "");
    if (turn) {
      turn.asOwner = undefined;
      const scope = this.offers.get(turn);
      if (scope) scope.asOwner = undefined;
    }
  }

  attend(botId: string, slot: string): void {
    const starting = this.starting.get(slot);
    if (starting?.botId === botId) starting.attended = true;
    const id = this.threads.get(slot);
    const live = id && this.turns.get(id);
    if (live && live.botId === botId) live.attended = true;
  }

  settle(turnId: string): void {
    const turn = this.turns.get(turnId);
    for (const [slot, id] of this.threads) if (id === turnId) this.threads.delete(slot);
    this.turns.delete(turnId);
    if (!turn?.nowWatch.length) return;
    let next = 0;
    const settle = () => {
      while (next < turn.nowWatch.length && turn.nowWatch[next]!.settle(settle)) next++;
    };
    settle();
  }
}

export const turnRegistry = new TurnRegistry();
