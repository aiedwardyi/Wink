import { isVoiceLine, type CallTag } from "../../shared/live-call.ts";
import { isWakeCard } from "../../shared/routine-run.ts";
import { isConflictNotice } from "../../shared/sync-notice.ts";

export const isLiveArrival = (frame: { imported?: boolean; replayed?: boolean }) => !frame.imported && !frame.replayed;

/** Internal wake cards, engine summaries, room echoes and old sync notices stay out of chat. */
export function isShownMessage(message: { role?: string; kind?: string; summarized?: boolean; roomEcho?: unknown; routineRun?: { wake?: boolean }; tool?: { name: string } }): boolean {
  return !isWakeCard(message) && !isConflictNotice(message) && !(message.role === "bot" && (message.summarized || message.roomEcho));
}

export type CountedMessage = { id?: string; role?: string; kind?: string; text?: string; roomFiles?: readonly unknown[]; summarized?: boolean; at?: number; call?: CallTag; author?: { kind: string } };
export const isReply = (message: CountedMessage) => (message.role === "bot" || message.author?.kind === "person") && message.kind === "text"
  && !isVoiceLine(message) && isShownMessage(message) && (message.role !== "bot" || Boolean(message.text?.trim() || message.roomFiles?.length));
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
