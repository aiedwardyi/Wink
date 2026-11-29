// A bot's memory check: long lines, side files with no pointer, auto notes
// a full file turned away, claims with no where, copies a fix left behind.
// Computed after a reply settles, never at send.
import { setImmediate } from "node:timers/promises";

import { claimNotice, copiesNotice, replacedLines, type ReplacedLine, type StaleCopy } from "./memory-claims.ts";
import { OVERFLOW_FILE, type DroppedNotes } from "./memory-pass.ts";
import { sessionNoticeDue, type SessionNoticeMarks } from "./session-notice.ts";
import { MEMORY_LINE_MAX_BYTES, type MemoryHealth } from "./workspace.ts";

const LISTED_ORPHANS = 3;
const WATCHED_LINES = 10;

const monthDay = (ms: number) => {
  const date = new Date(ms);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

function listed(names: string[]): string {
  const shown = names.slice(0, LISTED_ORPHANS);
  const more = names.length - shown.length;
  const items = more ? [...shown, `${more} more`] : shown;
  return items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

const notes = (count: number) => (count === 1 ? "1 auto note" : `${count} auto notes`);

export function memoryNotice(health: MemoryHealth, dropped?: DroppedNotes): string {
  const { longLines, orphans, untriggered = [] } = health;
  const parts = [
    longLines === 1 ? `1 line is over ${MEMORY_LINE_MAX_BYTES} bytes` : longLines ? `${longLines} lines are over ${MEMORY_LINE_MAX_BYTES} bytes` : "",
    orphans.length
      ? `${listed(orphans.map((name) => `memory/${name}`))} ${orphans.length === 1 ? "has" : "have"} no pointer line in MEMORY.md`
      : "",
    untriggered.length
      ? `${listed(untriggered.map((name) => `memory/${name}`))} ${untriggered.length === 1 ? "has a pointer line" : "have pointer lines"} that never ${untriggered.length === 1 ? "says" : "say"} when to read ${untriggered.length === 1 ? "it" : "them"}`
      : "",
    dropped?.lost?.dropped
      ? `${notes(dropped.lost.dropped)} since ${monthDay(dropped.lost.since)} ${dropped.lost.dropped === 1 ? "was" : "were"} not saved because the file is full`
      : "",
    dropped?.dropped ? `${notes(dropped.dropped)} since ${monthDay(dropped.since)} went to memory/${OVERFLOW_FILE} because MEMORY.md is full` : "",
  ].filter(Boolean);
  if (!parts.length) return "";
  const move = longLines || dropped?.dropped || dropped?.lost?.dropped;
  const fix = [
    move ? "This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole." : "",
    orphans.length ? (move ? "Add the missing pointer lines too." : "This session, add a short pointer line in MEMORY.md for each, saying when to read it.") : "",
    untriggered.length ? `This session, end each of those pointer lines with when to read the file, like "read memory/${untriggered[0]} before X".` : "",
    "Put pointer lines in the first 200 lines. Use the file edit tool, not scripts. Recheck no original line was lost.",
  ].filter(Boolean).join(" ");
  return `[Memory check: ${parts.join("; ")}. ${fix}]`;
}

export interface MemoryHealthCheckDeps {
  health: (botId: string) => MemoryHealth;
  dropped: (botId: string) => DroppedNotes | undefined;
  /** Side-file rows that may still say a replaced MEMORY.md line. */
  copies?: (botId: string, replaced: ReplacedLine[]) => Promise<StaleCopy[]>;
  now?: () => number;
}

/* oxlint-disable anti-slop/no-unknown-parameters -- provider resume cursors are opaque. */
export interface MemoryHealthCheck {
  /** Resolves once a copy search it started has landed. */
  refresh(botId: string): Promise<void>;
  /** One bot per event-loop turn, so boot never waits on file reads. */
  refreshAll(botIds: string[]): Promise<void>;
  /** The cached notice when due in this provider session, else "". No I/O. */
  take(botId: string, threadId: string, cursor: unknown): string;
  settled(botId: string, threadId: string, cursor: unknown): Promise<void>;
}

const cursorKey = (cursor: unknown) => (cursor === undefined || cursor === null ? "" : JSON.stringify(cursor));
/* oxlint-enable anti-slop/no-unknown-parameters */

// the claim and copy parts show again whenever their text changes, so a new flag never waits for a new session
const PARTS = [
  { name: "memory-health", changes: false },
  { name: "memory-claims", changes: true },
  { name: "memory-copies", changes: true },
] as const;
type Part = (typeof PARTS)[number]["name"];

export function createMemoryHealthCheck(deps: MemoryHealthCheckDeps): MemoryHealthCheck {
  const now = deps.now ?? Date.now;
  const notices = new Map<Part, Map<string, string>>(PARTS.map(({ name }) => [name, new Map()]));
  const shown: SessionNoticeMarks = {};
  const shownText = new Map<string, string>();
  const comebacks = new Map<string, number>();
  const loaded = new Map<string, string>();
  const watched = new Map<string, ReplacedLine[]>();
  const runs = new Map<string, number>();
  const key = (part: Part, threadId: string) => `${part}:${threadId}`;
  const put = (part: Part, botId: string, notice: string) => {
    const held = notices.get(part)!;
    // a part that cleared and came back is news again, even in words this session saw
    if (notice && !held.has(botId)) comebacks.set(key(part, botId), (comebacks.get(key(part, botId)) ?? 0) + 1);
    if (notice) held.set(botId, notice);
    else held.delete(botId);
  };
  // the read stays synchronous, so a failure reaches the caller as before; only the copy search is async
  const refresh = (botId: string): Promise<void> => {
    const health = deps.health(botId);
    put("memory-health", botId, memoryNotice(health, deps.dropped(botId)));
    put("memory-claims", botId, claimNotice(health.claims ?? []));
    const prev = loaded.get(botId);
    if (health.memory === undefined) loaded.delete(botId);
    else loaded.set(botId, health.memory);
    const replaced = prev !== undefined && health.memory !== undefined && prev !== health.memory ? replacedLines(prev, health.memory) : [];
    // a line put back ends its watch; a watch ends once no copy is left
    const watching = [...(watched.get(botId) ?? []).filter((line) => !health.memory?.includes(line.before)), ...replaced]
      .filter((line, at, all) => all.findIndex((other) => other.before === line.before) === at)
      .slice(-WATCHED_LINES);
    const run = (runs.get(botId) ?? 0) + 1;
    runs.set(botId, run);
    if (!watching.length || !deps.copies) {
      watched.delete(botId);
      put("memory-copies", botId, "");
      return Promise.resolve();
    }
    watched.set(botId, watching);
    return deps.copies(botId, watching).then((found) => {
      if (runs.get(botId) !== run) return;
      watched.set(botId, watching.filter((line) => found.some((copy) => copy.before === line.before)));
      put("memory-copies", botId, copiesNotice(found));
    }, () => {});
  };
  return {
    refresh,
    async refreshAll(botIds) {
      for (const botId of botIds) {
        await setImmediate();
        await refresh(botId);
      }
    },
    take(botId, threadId, cursor) {
      const at = now();
      const session = cursorKey(cursor);
      return PARTS.flatMap(({ name, changes }) => {
        const notice = notices.get(name)!.get(botId);
        const mark = key(name, threadId);
        if (!notice) return [];
        const seen = `${comebacks.get(key(name, botId))}\n${notice}`;
        if (!(changes && shownText.get(mark) !== seen) && !sessionNoticeDue(shown, session, mark, at)) return [];
        shown[mark] = { cursor: session, at };
        shownText.set(mark, seen);
        return [notice];
      }).join("\n\n");
    },
    settled(botId, threadId, cursor) {
      // a fresh session has a cursor only once the turn that carried the notice ran
      for (const { name } of PARTS) {
        const mark = shown[key(name, threadId)];
        if (mark?.cursor === "") mark.cursor = cursorKey(cursor);
      }
      return refresh(botId);
    },
  };
}
