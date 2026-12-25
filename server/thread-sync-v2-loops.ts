import type { DatabaseSync } from "node:sqlite";

import type { rowReader } from "./thread-sync-v2-split.ts";

/** Finds loops below new `parents` without a read of the way between rows that stand far apart. A loop that goes up from a stored row has to come back in below it, and only a row that is put there does that. */
export function loopFinder(db: DatabaseSync, threadId: string, row: ReturnType<typeof rowReader>, parents: Record<string, string | null>) {
  const child = db.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ? LIMIT 1");
  const crossed = new Set<string>();
  const looked = new Set<string>();
  /** Marks the rows on the way up from `to` as far as the row it shares with the way up from `from`. */
  const cross = (from: string, to: string) => {
    const pair = JSON.stringify([from, to]);
    if (looked.has(pair)) return;
    looked.add(pair);
    const over = new Set([from]);
    const way = new Set([to]);
    let a: string | null = from;
    let b: string | null = to;
    while ((a || b) && !(a && way.has(a)) && !(b && over.has(b))) {
      a = a && row(a).parent;
      if (a && over.has(a)) a = null;
      if (a) over.add(a);
      b = b && row(b).parent;
      if (b && way.has(b)) b = null;
      if (b) way.add(b);
    }
    const meet = a && way.has(a) ? a : b;
    for (const id of way) {
      if (id === meet) break;
      crossed.add(id);
    }
  };
  return {
    /** Has to run again once `parents` changed. `places` are other rows a row could stand below. */
    look(places: ReadonlyMap<string, ReadonlyArray<string | null>> = new Map()): void {
      for (const id of new Set([...Object.keys(parents), ...places.keys()])) {
        // a stored row can stand below one that comes only now
        if (!row(id).stored && !child.get(threadId, id)) continue;
        const passed = new Set<string>();
        const open = [id];
        for (let at = open.pop(); at; at = open.pop()) {
          if (passed.has(at)) continue;
          passed.add(at);
          for (const to of [parents[at], ...places.get(at) ?? []]) {
            if (!to) continue;
            if (!row(to).stored) open.push(to);
            else if (to !== row(id).parent) cross(id, to);
          }
        }
      }
    },
    /** The row above `at`, notices left out, or null where no loop goes on. */
    up(at: string): string | null {
      let next = Object.hasOwn(parents, at) ? parents[at]! : row(at).parent;
      while (next && (next !== row(at).parent || crossed.has(at))) {
        if (!row(next).notice) return next;
        at = next;
        next = row(at).parent;
      }
      return null;
    },
  };
}
