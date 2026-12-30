import { isVoiceLine, type CallTag } from "../../shared/live-call.ts";
import { isWakeCard } from "../../shared/routine-run.ts";
import { isConflictNotice } from "../../shared/sync-notice.ts";

export const isLiveArrival = (frame: { imported?: boolean; replayed?: boolean }) => !frame.imported && !frame.replayed;

/** Internal wake cards, engine summaries, room echoes and old sync notices stay out of chat. */
export function isShownMessage(message: { role?: string; kind?: string; summarized?: boolean; roomEcho?: unknown; routineRun?: { wake?: boolean }; tool?: { name: string } }): boolean {
  return !isWakeCard(message) && !isConflictNotice(message) && !(message.role === "bot" && (message.summarized || message.roomEcho));
}

export type CountedMessage = { id?: string; role?: string; kind?: string; text?: string; roomFiles?: readonly unknown[]; summarized?: boolean; replySource?: string; steered?: boolean; at?: number; call?: CallTag; author?: { kind: string } };
export const isReply = (message: CountedMessage) => (message.role === "bot" || message.author?.kind === "person") && message.kind === "text"
  && !isVoiceLine(message) && isShownMessage(message) && (message.role !== "bot" || Boolean(message.text?.trim() || message.roomFiles?.length));
/** What a bot says while it works: shown, but its turn's one new reply is the answer. */
export const isWorkingNote = (message: { replySource?: string }) => message.replySource === "commentary" || isShortVersion(message);
/** The engine's short version of a long note. */
export const isShortVersion = (message: { replySource?: string }) => message.replySource === "summary";
/** A call says a short version only when its turn ended with nothing else. */
export const isHeldInCall = (rows: readonly (CountedMessage & { replyTurnId?: string })[], message: CountedMessage & { replyTurnId?: string }, busy: boolean) => isShortVersion(message)
  && (busy || rows.some((row) => row.replyTurnId === message.replyTurnId && isNewReply(row)));
export const isNewReply = (message: CountedMessage) => isReply(message) && !isWorkingNote(message);
/** A turn's rows without its working notes, or all of them when it has no answer. */
export const answerRows = <T extends CountedMessage>(turn: readonly T[]): readonly T[] => turn.some(isNewReply) ? turn.filter((row) => !isWorkingNote(row)) : turn;
/** Where the row at `at` last had its question: an answer above a line steered into the turn does not answer that line. */
export const askedFrom = (rows: readonly CountedMessage[], at: number) => rows.findLastIndex((row, i) => i < at && row.role === "user" && row.steered) + 1;
/** A working note whose turn has its answer above it, with no line steered in between. */
export const isLateNote = (rows: readonly (CountedMessage & { replyTurnId?: string })[], at: number) => isWorkingNote(rows[at]!) && Boolean(rows[at]!.replyTurnId)
  && rows.slice(askedFrom(rows, at), at).some((row) => row.replyTurnId === rows[at]!.replyTurnId && isNewReply(row));
/** New replies among these rows: each answer, and one for a turn that wrote only working notes, unless `counted` elsewhere. */
export function newReplies(rows: ReadonlyArray<CountedMessage & { replyTurnId?: string }>, places: number[], counted: ReadonlyArray<string | undefined> = []): number {
  const replies = places.filter((at) => isReply(rows[at]!));
  const answers = replies.filter((at) => isNewReply(rows[at]!));
  const answered = new Set([...counted, ...answers.map((at) => rows[at]!.replyTurnId)]);
  const notes = new Set(replies.filter((at) => !answered.has(rows[at]!.replyTurnId)));
  if (!notes.size) return answers.length;
  // An answer outside the unread rows rules out later notes only until the next steer.
  const earlier = new Set<string>();
  const noted = new Set<string | undefined>();
  rows.forEach((row, at) => {
    const turn = row.replyTurnId;
    if (notes.has(at) && (!turn || !earlier.has(turn))) noted.add(turn);
    if (row.role === "user" && row.steered) earlier.clear();
    else if (turn && isNewReply(row)) earlier.add(turn);
  });
  return answers.length + noted.size;
}
export const readBoundary = (message: CountedMessage, readAt?: number) => readAt === undefined
  ? message.role === "user" && message.author?.kind !== "person"
  : (message.at ?? Infinity) <= readAt;

const cleared = new WeakMap<object, unknown>();

/** A chat's rows without old sync notices: what hung from one hangs from the row above it. The same array when it has none. */
export function withoutNotices<T extends Parameters<typeof isConflictNotice>[0] & { id: string; parentId?: string | null; sentAfterId?: string | null }>(rows: T[]): T[] {
  if (!cleared.has(rows)) {
    const above = new Map(rows.filter(isConflictNotice).map((row) => [row.id, row.parentId]));
    const shown = (id?: string | null) => { for (let n = above.size; id && n && above.has(id); n--) id = above.get(id); return id; };
    cleared.set(rows, above.size ? rows.filter((row) => !above.has(row.id)).map((row) => (
      above.has(row.parentId ?? "") || above.has(row.sentAfterId ?? "") ? { ...row, parentId: shown(row.parentId), sentAfterId: shown(row.sentAfterId) } : row)) : rows);
  }
  // SAFETY: only the line above writes here, with rows of the same list.
  return cleared.get(rows) as T[];
}
