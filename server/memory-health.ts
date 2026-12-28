// A bot's memory check: long lines and side files with no pointer.
// Computed after a reply settles, never at send.
import { setImmediate } from "node:timers/promises";

import { sessionNoticeDue, type SessionNoticeMarks } from "./session-notice.ts";
import { MEMORY_LINE_MAX_BYTES, type MemoryHealth } from "./workspace.ts";

const LISTED_ORPHANS = 3;

function listed(names: string[]): string {
  const shown = names.slice(0, LISTED_ORPHANS);
  const more = names.length - shown.length;
  const items = more ? [...shown, `${more} more`] : shown;
  return items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

export function memoryNotice(health: MemoryHealth): string {
  const { longLines, orphans, untriggered = [] } = health;
  const parts = [
    longLines === 1 ? `1 line is over ${MEMORY_LINE_MAX_BYTES} bytes` : longLines ? `${longLines} lines are over ${MEMORY_LINE_MAX_BYTES} bytes` : "",
    orphans.length
      ? `${listed(orphans.map((name) => `memory/${name}`))} ${orphans.length === 1 ? "has" : "have"} no pointer line in MEMORY.md`
      : "",
    untriggered.length
      ? `${listed(untriggered.map((name) => `memory/${name}`))} ${untriggered.length === 1 ? "has a pointer line" : "have pointer lines"} that never ${untriggered.length === 1 ? "says" : "say"} when to read ${untriggered.length === 1 ? "it" : "them"}`
      : "",
  ].filter(Boolean);
  if (!parts.length) return "";
  const fix = [
    longLines ? "This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole." : "",
    orphans.length ? (longLines ? "Add the missing pointer lines too." : "This session, add a short pointer line in MEMORY.md for each, saying when to read it.") : "",
    untriggered.length ? `This session, end each of those pointer lines with when to read the file, like "read memory/${untriggered[0]} before X".` : "",
    "Put pointer lines near the top. Use the file edit tool, not scripts. Recheck no original line was lost.",
  ].filter(Boolean).join(" ");
  return `[Memory check: ${parts.join("; ")}. ${fix}]`;
}

export interface MemoryHealthCheckDeps {
  health: (botId: string) => MemoryHealth;
  now?: () => number;
}

/* oxlint-disable anti-slop/no-unknown-parameters -- provider resume cursors are opaque. */
export interface MemoryHealthCheck {
  refresh(botId: string): void;
  /** One bot per event-loop turn, so boot never waits on file reads. */
  refreshAll(botIds: string[]): Promise<void>;
  /** The cached notice when due in this provider session, else "". No I/O. */
  take(botId: string, threadId: string, cursor: unknown, marks?: Array<() => void>): string;
  settled(botId: string, threadId: string, cursor: unknown): void;
}

const cursorKey = (cursor: unknown) => (cursor === undefined || cursor === null ? "" : JSON.stringify(cursor));
/* oxlint-enable anti-slop/no-unknown-parameters */

export function createMemoryHealthCheck(deps: MemoryHealthCheckDeps): MemoryHealthCheck {
  const now = deps.now ?? Date.now;
  const notices = new Map<string, string>();
  const shown: SessionNoticeMarks = {};
  const key = (threadId: string) => `memory-health:${threadId}`;
  const refresh = (botId: string) => {
    const notice = memoryNotice(deps.health(botId));
    if (notice) notices.set(botId, notice);
    else notices.delete(botId);
  };
  return {
    refresh,
    async refreshAll(botIds) {
      for (const botId of botIds) {
        await setImmediate();
        refresh(botId);
      }
    },
    take(botId, threadId, cursor, marks) {
      const notice = notices.get(botId);
      if (!notice) return "";
      const at = now();
      const session = cursorKey(cursor);
      if (!sessionNoticeDue(shown, session, key(threadId), at)) return "";
      if (marks) marks.push(() => { shown[key(threadId)] = { cursor: "", at }; });
      else shown[key(threadId)] = { cursor: session, at };
      return notice;
    },
    settled(botId, threadId, cursor) {
      // a fresh session has a cursor only once the turn that carried the notice ran
      const mark = shown[key(threadId)];
      if (mark?.cursor === "") mark.cursor = cursorKey(cursor);
      refresh(botId);
    },
  };
}
