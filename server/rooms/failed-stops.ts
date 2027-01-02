import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";

const saved = z.array(z.object({ roomId: z.string(), by: z.string(), seq: z.number().int().nonnegative() }));

/** A room whose database refused Stop still has to reject late replies after a restart. */
export function failedStops(file: () => string) {
  const cache = new WeakMap<DatabaseSync, z.infer<typeof saved>>();
  const path = () => file() + ".stopped";
  const read = (db: DatabaseSync) => {
    let rows = cache.get(db);
    if (!rows) {
      rows = existsSync(path()) ? saved.parse(JSON.parse(readFileSync(path(), "utf8"))) : [];
      cache.set(db, rows);
    }
    return rows;
  };
  const save = (db: DatabaseSync, rows: z.infer<typeof saved>) => {
    writeFileAtomic(path(), JSON.stringify(rows), { mode: 0o600 });
    cache.set(db, rows);
  };
  return {
    keep(db: DatabaseSync, roomId: string, by: string, seq: number) {
      const rows = read(db);
      const old = rows.find(row => row.roomId === roomId && row.by === by);
      if (old) old.seq = Math.max(old.seq, seq);
      else rows.push({ roomId, by, seq });
      save(db, rows);
    },
    merge(db: DatabaseSync, roomId: string, stops: Map<string, number>) {
      for (const row of read(db)) {
        if (row.roomId === roomId) stops.set(row.by, Math.max(row.seq, stops.get(row.by) ?? 0));
      }
    },
    forget(db: DatabaseSync, roomId: string) {
      const rows = read(db);
      if (rows.some(row => row.roomId === roomId)) save(db, rows.filter(row => row.roomId !== roomId));
    },
  };
}
