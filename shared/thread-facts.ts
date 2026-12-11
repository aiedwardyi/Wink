import { isVoiceLine, type CallTag } from "./live-call.ts";
import { AskScan, isOpenRequest, type AskState } from "./open-question.ts";
import { isPaneNote } from "./pane-note.ts";
import type { VerifyCardData } from "./live-verify.ts";
import type { JobLine } from "./room-job-lines.ts";

export const BOUND_ROWS = 3_000;
export const THREAD_WINDOW_ROWS = 200;
export const THREAD_FACTS_HEADER = "x-thread-facts";
export const THREAD_FACTS_QUERY = "threadFacts";

type Row = Parameters<typeof isOpenRequest>[0] & {
  id: string;
  at: number;
  parentId?: string | null;
  summarized?: boolean;
  roomEcho?: unknown;
  call?: CallTag;
  quick?: { state: string; askId?: string };
  tool?: { name: string; ok?: boolean; tidy?: unknown };
  verify?: VerifyCardData;
};

export type Version = { versionIndex: number; versionCount: number; prevVersionId?: string; nextVersionId?: string };
export type QuestionStatus = Exclude<AskState, { state: "answered" }> | { state: "answered"; reply: string };

export interface ThreadFacts<T> extends ThreadRowFacts<T> {
  questions: T[];
  questionStatuses: Record<string, QuestionStatus>;
  latestQuestionId?: string;
  hasRequest: boolean;
  requests: T[];
  workerRows: readonly T[];
  memoryReceipts: readonly T[];
  check?: T;
  firstPrompt?: T;
  lastPrompt?: T;
  lastShown?: T;
  answeredPrompt?: { answerId: string; prompt: T };
  roomJobLines?: readonly JobLine[];
  unread: number;
  readAt?: number;
}

/** Navigation details only for the delivered rows. They travel with scrollback as well. */
export interface ThreadRowFacts<T> {
  versions?: Record<string, Version>;
  quickQuotes?: Record<string, T>;
}

export interface ThreadWindow<T> extends ThreadRowFacts<T> {
  messages: T[];
  hasMore: boolean;
  olderCursor: string | null;
}

export function isShownMessage(message: { role?: string; summarized?: boolean; roomEcho?: unknown }): boolean {
  return !(message.role === "bot" && (message.summarized || message.roomEcho));
}

export function isRegenerableAnswer(row: Pick<Row, "role" | "kind" | "call" | "summarized" | "roomEcho" | "quick">): boolean {
  return row.role === "bot" && row.kind === "text" && !isVoiceLine(row) && isShownMessage(row) && row.quick?.state !== "answer";
}

type Reply = { role?: string; kind?: string; summarized?: boolean; roomEcho?: unknown; at?: number; call?: CallTag; author?: { kind: string } };

export function isUnreadReply(message: Reply): boolean {
  return (message.role === "bot" || message.author?.kind === "person") && message.kind === "text" && !isVoiceLine(message) && isShownMessage(message);
}

export function unreadReplyCountBack(unread: boolean | undefined, readAt: number | undefined, rows: readonly Reply[]): number {
  if (!unread) return 0;
  let count = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (readAt === undefined ? row.role === "user" && row.author?.kind !== "person" : (row.at ?? Infinity) <= readAt) break;
    if (isUnreadReply(row)) count++;
  }
  return Math.max(1, count);
}

export function isWorkerRow(row: { kind: string; text?: string }): boolean {
  return row.kind === "launch" || (row.kind === "note" && Boolean(row.text && isPaneNote(row.text)));
}

export function isMemoryReceipt(row: { kind: string; tool?: { name: string; ok?: boolean; tidy?: unknown } }): boolean {
  return row.kind === "activity" && row.tool?.name === "memory.save" && row.tool.ok !== false && !row.tool.tidy;
}

export function isVersion(row: { role: string; kind: string }): boolean {
  return row.role === "user" && row.kind === "text";
}

export function versionFor<T extends { id: string }>(siblings: readonly T[], row: T): Version {
  const index = siblings.findIndex((sibling) => sibling.id === row.id);
  return {
    versionIndex: index, versionCount: siblings.length,
    prevVersionId: siblings[index - 1]?.id, nextVersionId: siblings[index + 1]?.id,
  };
}

export function quoteAskId(row: Pick<Row, "kind" | "quick">): string | undefined {
  return row.kind === "text" && row.quick?.state === "answer" ? row.quick.askId : undefined;
}

export class ThreadFactsScan<T extends Row> {
  private attention = new AskScan<T>();
  private branchAttention?: AskScan<T>;
  private hasRequest = false;
  private requests: T[] = [];
  private workerRows: T[] = [];
  private memoryReceipts: T[] = [];
  private check?: T;
  private firstPrompt?: T;
  private lastPrompt?: T;
  private lastShown?: T;
  private answeredPrompt?: ThreadFacts<T>["answeredPrompt"];
  private quickAsks = new Map<string, T>();
  private lastText?: T;
  private lastQuote?: T;
  private replyCount = 0;
  private repliesAtUser = 0;
  // Each entry is the newest row at or below its timestamp. A later lower
  // timestamp shadows older entries, even when imported clocks move backward.
  private stamps: number[] = [];
  private repliesAt: number[] = [];

  constructor(separateBranch = false) {
    if (separateBranch) this.branchAttention = new AskScan<T>();
  }

  appendAttention(row: T): void {
    if (row.kind === "options") {
      this.attention.append(row);
      if (isOpenRequest(row)) this.hasRequest = true;
    } else if (row.kind === "text" && row.role === "user") this.attention.append(row);
    else if (isMemoryReceipt(row)) this.memoryReceipts.push(row);
  }

  appendOffPath(row: T): void {
    this.branchAttention ??= this.attention.fork();
    this.appendAttention(row);
  }

  appendPath(row: T): void {
    this.branchAttention?.append(row);
    const kind = row.kind;
    if (kind === "text") {
      if (isShownMessage(row) && row.text?.trim()) this.lastShown = row;
      if (isRegenerableAnswer(row)) this.answeredPrompt = this.lastPrompt ? { answerId: row.id, prompt: this.lastPrompt } : undefined;
      const askId = quoteAskId(row);
      this.lastQuote = askId && this.lastText?.id !== askId ? this.quickAsks.get(askId) : undefined;
      if (row.quick?.state === "asked") this.quickAsks.set(row.id, row);
      this.lastText = row;
      if (isUnreadReply(row)) this.replyCount++;
      if (row.role === "user") {
        this.firstPrompt ??= row;
        this.lastPrompt = row;
      }
    } else if (kind === "options" && isOpenRequest(row)) this.requests.push(row);
    else if (kind === "note" && row.verify) this.check = row;
    if (row.role === "user" && row.author?.kind !== "person") this.repliesAtUser = this.replyCount;
    if ((kind === "launch" || kind === "note") && isWorkerRow(row)) this.workerRows.push(row);
    const at = row.at ?? Infinity;
    const end = this.stamps.length;
    if (end === 0 || this.stamps[end - 1]! < at) {
      this.stamps.push(at);
      this.repliesAt.push(this.replyCount);
    } else {
      const index = this.bound(at, false);
      this.stamps[index] = at;
      this.repliesAt[index] = this.replyCount;
      this.stamps.length = this.repliesAt.length = index + 1;
    }
  }

  unread(readAt?: number): number {
    const read = readAt === undefined ? this.repliesAtUser : (this.repliesAt[this.bound(readAt, true) - 1] ?? 0);
    return Math.max(1, this.replyCount - read);
  }

  private bound(at: number, inclusive: boolean): number {
    let lo = 0;
    let hi = this.stamps.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const stamp = this.stamps[mid]!;
      if (stamp < at || (inclusive && stamp === at)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  snapshot(readAt?: number): ThreadFacts<T> {
    const questionStatuses: Record<string, QuestionStatus> = Object.create(null);
    for (const [row, state] of (this.branchAttention ?? this.attention).states()) {
      questionStatuses[row.id] = state.state === "answered" ? { state: "answered", reply: state.reply } : state;
    }
    return {
      questions: this.attention.waiting(), questionStatuses, latestQuestionId: this.attention.latestId(), hasRequest: this.hasRequest,
      requests: this.requests, workerRows: this.workerRows, memoryReceipts: this.memoryReceipts,
      check: this.check, firstPrompt: this.firstPrompt, lastPrompt: this.lastPrompt,
      lastShown: this.lastShown, answeredPrompt: this.answeredPrompt, unread: this.unread(readAt), readAt,
      quickQuotes: this.lastQuote && this.lastText ? { [this.lastText.id]: this.lastQuote } : undefined,
    };
  }
}

/** Attention and receipts keep the original insertion order for bot chats.
 * Branch-dependent facts follow the selected path. Linear rooms use one input for both. */
export function threadFacts<T extends Row>(path: readonly T[], transcript: readonly T[] = path): ThreadFactsScan<T> {
  const separateBranch = path !== transcript && (path.length !== transcript.length || path.some((row, index) => row !== transcript[index]));
  const result = new ThreadFactsScan<T>(separateBranch);
  if (separateBranch) {
    for (const row of path) result.appendPath(row);
    for (const row of transcript) result.appendAttention(row);
  } else {
    for (const row of path) {
      result.appendPath(row);
      result.appendAttention(row);
    }
  }
  return result;
}
