// A group member's turn on its own hidden run thread, so several members can
// answer one line at once: the driver, the event fold and every thread-keyed
// map see one turn per thread. The room keeps the context, tools and cards;
// the run's finished rows land in the room as one block.
import { randomUUID } from "node:crypto";
import { mentionedBots, typedText } from "../../shared/room-routing.ts";
import { groupOthers } from "../group-responders.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import type { Message, RowMark, Store } from "../store.ts";
import { RUN_THREAD_PREFIX } from "./run-thread.ts";

export interface MemberRun {
  groupId: string;
  roomThreadId: string;
  botId: string;
  since: number;
}

/** One round of a line: each member reads the room up to the line, never another member's answer. */
export interface MemberRound {
  /** The room up to the line, read when a member builds its context, not when the round opens. */
  read(): { messages: Message[]; referenceMessages: Message[] };
  /** Builds the model context once per context window; `first` saves the summary it may have made. */
  prepare<T>(contextWindow: number, build: () => Promise<T>): { prepared: Promise<T>; first: boolean };
}

/** The member's run on a round: the run thread its turn is keyed on, and the room it read. */
export interface MemberRunTurn {
  threadId: string;
  round: MemberRound;
  peers: readonly string[];
  followups: Array<() => Promise<boolean>>;
}

type Round = {
  instructionId: string;
  runs: Set<string>;
  held: number;
  built: Map<number, Promise<unknown>>;
  read?: ReturnType<typeof roomUpTo>;
};
const MAX_PARALLEL_REPLIES = 4;

export function explicitlyTaggedMembers(group: GroupRecord, text: string, bots: BotRecord[], picked?: string[]) {
  return mentionedBots(typedText(text), bots, picked, groupOthers(group));
}

export async function runParallelReplies<T>(members: readonly T[], cancelled: () => boolean, run: (member: T) => Promise<unknown>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(members.length, MAX_PARALLEL_REPLIES) }, async () => {
    while (!cancelled() && next < members.length) await run(members[next++]!);
  });
  const results = await Promise.allSettled(workers);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/** The room as it stood at the line: rows after it, such as another member's answer, belong to no member's read. */
export function roomUpTo(store: Pick<Store, "activePath" | "messagesFor">, roomThreadId: string, instructionId: string) {
  const cut = (rows: Message[]) => {
    const at = rows.findIndex((row) => row.id === instructionId);
    return at < 0 ? rows : rows.slice(0, at + 1);
  };
  return { messages: cut(store.activePath(roomThreadId)), referenceMessages: cut(store.messagesFor(roomThreadId)) };
}

type RunStore = Pick<Store, "activePath" | "messagesFor" | "findLast" | "rowsSince" | "appendMessage" | "deleteThreadRecord" | "threadIdsFrom">;

export class MemberRuns {
  private readonly runs = new Map<string, MemberRun & { round: Round }>();
  private readonly rounds = new Map<string, Round>();
  private readonly requests = new Map<string, { threadId: string; requestId: string }>();

  private readonly store: RunStore;

  constructor(store: RunStore) {
    this.store = store;
  }

  /** A member's run for a line: its run thread, and the round its context reads. Reads nothing of the room. */
  turn(groupId: string, roomThreadId: string, botId: string, instructionId: string, parallel: Pick<MemberRunTurn, "peers" | "followups">): MemberRunTurn {
    const round = this.round(roomThreadId, instructionId);
    const threadId = this.open(groupId, roomThreadId, botId, round);
    const { store } = this;
    const built = round.built;
    return {
      threadId,
      ...parallel,
      round: {
        read: () => round.read ??= roomUpTo(store, roomThreadId, instructionId),
        prepare<T>(contextWindow: number, build: () => Promise<T>) {
          const shared = built.get(contextWindow) as Promise<T> | undefined;
          if (shared) return { prepared: shared, first: false };
          const prepared = build();
          built.set(contextWindow, prepared);
          return { prepared, first: true };
        },
      },
    };
  }

  /** Keeps the line's round, and the context it built, for every member the line runs; returns the let-go. */
  hold(roomThreadId: string, instructionId: string): () => void {
    const round = this.round(roomThreadId, instructionId);
    round.held++;
    return () => {
      round.held--;
      this.drop(roomThreadId, round);
    };
  }

  private round(roomThreadId: string, instructionId: string): Round {
    let round = this.rounds.get(roomThreadId);
    if (round?.instructionId !== instructionId) {
      round = { instructionId, runs: new Set(), held: 0, built: new Map() };
      this.rounds.set(roomThreadId, round);
    }
    return round;
  }

  private drop(roomThreadId: string, round: Round): void {
    if (!round.runs.size && !round.held && this.rounds.get(roomThreadId) === round) this.rounds.delete(roomThreadId);
  }

  /** One stable thread per (room task, bot), so its engine session is reused each round. */
  static threadId(roomThreadId: string, botId: string): string {
    return `${MemberRuns.prefix(roomThreadId)}${botId}`;
  }

  /** Every run thread of a room task starts with this, so storage finds them without this process's memory. */
  static prefix(roomThreadId: string): string {
    return `${RUN_THREAD_PREFIX}${roomThreadId}-`;
  }

  private open(groupId: string, roomThreadId: string, botId: string, round: Round): string {
    const threadId = MemberRuns.threadId(roomThreadId, botId);
    // rows left by a run the last process never committed
    if (!this.runs.has(threadId) && this.store.findLast(threadId, () => true)) this.store.deleteThreadRecord(threadId, false);
    this.runs.get(threadId)?.round.runs.delete(threadId);
    this.runs.set(threadId, { groupId, roomThreadId, botId, since: Date.now(), round });
    round.runs.add(threadId);
    return threadId;
  }

  get(threadId: string): MemberRun | undefined {
    return this.runs.get(threadId);
  }

  roomThread(threadId: string): string {
    return this.get(threadId)?.roomThreadId ?? threadId;
  }

  cardRequest(threadId: string, requestId: string): string {
    if (!this.runs.has(threadId)) return requestId;
    const key = `room-request-${randomUUID()}`;
    this.requests.set(key, { threadId, requestId });
    return key;
  }

  routeRequest(threadId: string, requestId: string) {
    if (!requestId.startsWith("room-request-")) return { threadId, requestId };
    const request = this.requests.get(requestId);
    return request && this.runs.get(request.threadId)?.roomThreadId === threadId ? request : undefined;
  }

  /** Whether the bot's run in that room is still open: its answer has not landed yet. */
  runningIn(botId: string, roomThreadId: string): boolean {
    return this.runs.has(MemberRuns.threadId(roomThreadId, botId));
  }

  /** The bot's open run in that room, where an answer to its card goes. */
  runThread(roomThreadId: string, botId: string): string | undefined {
    const threadId = MemberRuns.threadId(roomThreadId, botId);
    return this.runs.has(threadId) ? threadId : undefined;
  }

  /** The bot's open runs in every room, for when the bot goes. */
  of(botId: string): Array<{ threadId: string; roomThreadId: string }> {
    return [...this.runs].filter(([, run]) => run.botId === botId).map(([threadId, { roomThreadId }]) => ({ threadId, roomThreadId }));
  }

  /** The room's open runs, for Stop. */
  in(roomThreadId: string): Array<{ threadId: string; botId: string; since: number }> {
    return [...this.runs].filter(([, run]) => run.roomThreadId === roomThreadId).map(([threadId, { botId, since }]) => ({ threadId, botId, since }));
  }

  /** Copies the run's rows since `mark` into the room as one block, ids kept, then releases the run. */
  commit(threadId: string, mark: RowMark): Message[] {
    const run = this.runs.get(threadId);
    if (!run) return [];
    // the same ids, so what the turn noted about a row, such as the reply its question links to, finds it in the room
    const rows = this.store.rowsSince(threadId, mark).map(({ at: _at, parentId: _parentId, ...row }) => this.store.appendMessage(run.roomThreadId, row));
    this.release(threadId);
    return rows;
  }

  /** The run is over, landed or not: it owns nothing, and its round goes with its last run. */
  release(threadId: string): void {
    const run = this.runs.get(threadId);
    if (!run) return;
    this.runs.delete(threadId);
    for (const [key, request] of this.requests) if (request.threadId === threadId) this.requests.delete(key);
    run.round.runs.delete(threadId);
    this.drop(run.roomThreadId, run.round);
    this.store.deleteThreadRecord(threadId, false);
  }

  /** The room task is gone: so are its runs, including rows a run left before a restart. */
  forget(roomThreadId: string): void {
    if (roomThreadId.startsWith(RUN_THREAD_PREFIX)) return;
    for (const { threadId } of this.in(roomThreadId)) this.release(threadId);
    this.rounds.delete(roomThreadId);
    for (const threadId of this.store.threadIdsFrom(MemberRuns.prefix(roomThreadId))) this.store.deleteThreadRecord(threadId, false);
  }
}
