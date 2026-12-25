import type { PeerForumContext } from "./rooms/guards.ts";

export interface LiveTurn {
  botId: string;
  threadId: string;
  owner: "user" | "peer" | "room";
  /** Set by the chat that dispatched this turn. Missing means nobody is known to be watching. */
  attended?: boolean;
  depth: number;
  rootId: string | null;
  nowWatch: unknown[];
  docFix?: string;
  /** A typed user turn with the terminal mounted: a big plan saved in it gets the helper hint. */
  helperHint?: boolean;
  /** The per-turn rule opened import_memory saving when it was dispatched. */
  importMemory?: boolean;
  turnLineId?: string;
  /** Answers another bot, and traces back to a guest, a webhook or a read-only ask. */
  limited?: boolean;
  /** Traces back to a webhook, so files its lines link stay on this PC. */
  unshared?: boolean;
  /** Only this PC's owner is behind it: their own words, alarm or routine, or a helper such a turn started. */
  asOwner?: boolean;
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
    if (previous && previous !== turnId) this.turns.delete(previous);
    const live = { ...turn, rootId: turn.rootId ?? null, nowWatch: [] };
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

  adoptRoot(threadId: string, rootId: string): void {
    const starting = this.starting.get(threadId);
    if (starting) starting.rootId = rootId;
    const turnId = this.threads.get(threadId);
    const turn = turnId ? this.turns.get(turnId) : undefined;
    if (turn) turn.rootId = rootId;
  }

  /** Something that isn't the owner's joined the running turn. */
  dropOwner(slot: string): void {
    const turn = this.turns.get(this.threads.get(slot) ?? "");
    if (turn) turn.asOwner = undefined;
  }

  attend(botId: string, slot: string): void {
    const starting = this.starting.get(slot);
    if (starting?.botId === botId) starting.attended = true;
    const id = this.threads.get(slot);
    const live = id && this.turns.get(id);
    if (live && live.botId === botId) live.attended = true;
  }

  settle(turnId: string): void {
    for (const [slot, id] of this.threads) if (id === turnId) this.threads.delete(slot);
    this.turns.delete(turnId);
  }
}

export const turnRegistry = new TurnRegistry();
