import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DATA_DIR } from "./config.ts";
import { botReplyCounts } from "./message-db.ts";

const WEEKS = 26;
export type EarlierReplies = { engine: string; day: string; count: number };

export interface ReplyActivity {
  /** Includes device-only history. Keep this snapshot in memory only. */
  localOnly?: true;
  /** Local day of counts[0], a Sunday; the last count is today. */
  start: string;
  counts: number[];
  /** Local day of the first bot reply; busiest and total run from it. */
  since: string | null;
  busiest: { day: string; count: number } | null;
  total: number;
  /** Most worker panes open at once, all time. */
  workers: number;
  /** Replies per engine driver kind, biggest first. */
  engines: Array<{ engine: string; count: number }>;
}

const isoDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

function workerPeak(): number {
  try {
    const { count } = JSON.parse(readFileSync(join(DATA_DIR, "worker-peak.json"), "utf8")) as { count?: unknown };
    return Number.isSafeInteger(count) && (count as number) > 0 ? (count as number) : 0;
  } catch {
    return 0;
  }
}

type LocalEngine = (threadId: string, botId: string | null) => string | null;

function engineCounts(earlier: readonly EarlierReplies[], local: Awaited<ReturnType<typeof botReplyCounts>>["engines"], localEngine?: LocalEngine): ReplyActivity["engines"] {
  const counts = new Map<string, number>();
  for (const { engine, count } of earlier) counts.set(engine, (counts.get(engine) ?? 0) + count);
  for (const row of local) {
    const engine = row.engine ?? localEngine?.(row.threadId, row.botId);
    if (typeof engine === "string" && engine.trim()) counts.set(engine, (counts.get(engine) ?? 0) + row.count);
  }
  return [...counts].map(([engine, count]) => ({ engine, count })).sort((a, b) => b.count - a.count || a.engine.localeCompare(b.engine));
}

/** Bot replies per local day over the last 26 weeks, oldest first, with totals since the first reply. */
export async function replyActivity(now = Date.now(), localEngine?: LocalEngine, earlier: readonly EarlierReplies[] = []): Promise<ReplyActivity> {
  const today = new Date(now);
  const grid = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay() - (WEEKS - 1) * 7);
  // starts before any reply, so the first one's day comes out of the same read as the counts
  const midnights = [new Date(1970, 0, 0).getTime()];
  while (midnights.at(-1)! <= now) midnights.push(new Date(1970, 0, midnights.length).getTime());
  const { days: all, engines } = await botReplyCounts(midnights);
  for (const { day, count } of earlier) {
    const at = midnights.lastIndexOf(new Date(day + "T00:00:00").getTime());
    if (at in all) all[at]! += count;
  }
  const dayOf = (index: number) => isoDay(new Date(midnights[index]!));
  let busy = 0;
  all.forEach((count, day) => { if (count >= all[busy]!) busy = day; });
  const total = all.reduce((sum, count) => sum + count, 0);
  const firstDay = all.findIndex(Boolean);
  return {
    start: isoDay(grid),
    counts: all.slice(midnights.indexOf(grid.getTime())),
    since: firstDay < 0 ? null : dayOf(firstDay),
    busiest: total ? { day: dayOf(busy), count: all[busy]! } : null,
    total,
    workers: workerPeak(),
    engines: total ? engineCounts(earlier, engines, localEngine) : [],
  };
}
