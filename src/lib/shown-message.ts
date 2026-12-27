import { isWakeCard } from "../../shared/routine-run.ts";
import { isConflictNotice } from "../../shared/sync-notice.ts";

/** Internal wake cards, engine summaries, room echoes and old sync notices stay out of chat. */
export function isShownMessage(message: { role?: string; kind?: string; summarized?: boolean; roomEcho?: unknown; routineRun?: { wake?: boolean }; tool?: { name: string } }): boolean {
  return !isWakeCard(message) && !isConflictNotice(message) && !(message.role === "bot" && (message.summarized || message.roomEcho));
}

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
