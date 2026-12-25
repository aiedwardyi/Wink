import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { CONFLICT_NOTICE_V2 } from "./thread-sync.ts";
import { noticesOnPath, onActivePath, PATH_ROWS, pathHolds, syncPathChanged } from "./thread-sync-path.ts";
import { depthLead } from "./thread-sync-v2-depth.ts";
import { loopFinder } from "./thread-sync-v2-loops.ts";
import { rowReader, staysAbove } from "./thread-sync-v2-split.ts";
import type { SyncChange } from "./thread-sync-v2.ts";

type Row = { id: string; at: number; role: string; kind: string; text?: string; parentId?: string | null; tool?: { name: string } };

/** A repeatable random source, so a failing tree can be built again from its number. */
function random(seed: number) {
  let state = seed * 2_654_435_761 >>> 0;
  return (below: number) => {
    state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return ((state ^ state >>> 13) >>> 0) % below;
  };
}

const open: DatabaseSync[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

/** `size` rows, mostly one line when long, with branches, loops, parents that are not stored, null parents and rows without parentId, and any head. */
function tree(pick: (below: number) => number, size: number) {
  const db = new DatabaseSync(":memory:");
  open.push(db);
  db.exec(`CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));
    CREATE INDEX messages_parent ON messages(thread_id, json_extract(json, '$.parentId'));
    CREATE TABLE thread_state (thread_id TEXT PRIMARY KEY, active_leaf_id TEXT)`);
  const rows: Row[] = [];
  const any = () => `r${pick(size + 3)}`;
  for (let i = 0; i < size; i++) {
    const row: Row = { id: `r${i}`, at: i, role: "bot", kind: "text", text: "x" };
    const roll = pick(size < 100 ? 40 : 2_000);
    if (roll === 0) row.parentId = null;
    else if (roll === 1) row.parentId = `absent${pick(3)}`;
    else if (roll === 2) row.parentId = any();
    else if (roll === 3 || pick(8) === 0) row.parentId = i ? `r${Math.max(0, i - 1 - pick(6))}` : null;
    else if (roll !== 4) row.parentId = i ? `r${i - 1}` : null;
    if (pick(15) === 0) Object.assign(row, { kind: "activity", text: undefined, tool: { name: `error: ${CONFLICT_NOTICE_V2}` } });
    if (pick(size < 100 ? 20 : 2_000) !== 0) rows.push(row);
  }
  const put = db.prepare("INSERT INTO messages VALUES ('t', ?, ?, ?, ?, ?, ?)");
  for (const row of rows) put.run(row.id, row.at, row.role, row.kind, row.text ?? null, JSON.stringify(row));
  const roll = pick(12);
  const leaf = roll === 0 ? null : roll === 1 ? "absent0" : roll < 8 ? rows.at(-1)?.id ?? null : any();
  if (roll !== 2) db.prepare("INSERT INTO thread_state VALUES ('t', ?)").run(leaf);
  return { db, rows, any };
}

/** The walks the server thread ran before: each reads up from the head until it ends. */
const walked = {
  path: (db: DatabaseSync): Set<string> => new Set(db.prepare(`WITH RECURSIVE active(id) AS (
    SELECT active_leaf_id FROM thread_state WHERE thread_id = ?
    UNION SELECT json_extract(m.json, '$.parentId') FROM active a JOIN messages m ON m.thread_id = ? AND m.id = a.id WHERE a.id IS NOT NULL
  ) SELECT id FROM active WHERE id IS NOT NULL`).all("t", "t").map((row) => String(row.id))),
  noticed: (db: DatabaseSync): boolean => Boolean(db.prepare(`WITH RECURSIVE path(id) AS (
    SELECT active_leaf_id FROM thread_state WHERE thread_id = ?
    UNION SELECT json_extract(m.json, '$.parentId') FROM messages m JOIN path ON m.id = path.id WHERE m.thread_id = ?
  ) SELECT 1 FROM path JOIN messages m ON m.id = path.id WHERE m.thread_id = ? AND json_extract(m.json, '$.tool.name') = ? LIMIT 1`)
    .get("t", "t", "t", `error: ${CONFLICT_NOTICE_V2}`)),
};

/** The rows of a page that can move the path: an edit, the head's own row, or the parent of a stored row. */
function affected(db: DatabaseSync, rows: Row[], page: Row[], leaf: string | null): string[] {
  const stored = new Map(rows.map((row) => [row.id, JSON.stringify(row)]));
  return page.filter((row) => stored.has(row.id) ? stored.get(row.id) !== JSON.stringify(row)
    : row.id === leaf || db.prepare("SELECT 1 FROM messages WHERE json_extract(json, '$.parentId') = ?").get(row.id)).map((row) => row.id);
}

describe("random chats read as the whole-chat walks read them", () => {
  for (const [label, size, trees] of [["small", 14, 3_000], ["long", 900, 60]] as const) {
    it(`tells the same pages change the active path and finds the same notices (${label})`, () => {
      let asked = 0, changed = 0;
      for (let seed = 1; seed <= trees; seed++) {
        const pick = random(seed);
        const { db, rows, any } = tree(pick, size);
        const path = walked.path(db);
        // SAFETY: active_leaf_id is a nullable TEXT column.
        const leaf = db.prepare("SELECT active_leaf_id AS id FROM thread_state").get()?.id as string | null ?? null;
        const page = Array.from({ length: 1 + pick(4) }, (): Row => {
          const row = pick(6) ? rows[pick(Math.max(rows.length, 1))] : undefined;
          return row ? pick(4) ? { ...row, text: "edited" } : row : { id: pick(3) ? `absent${pick(3)}` : any(), at: 1, role: "bot", kind: "text", text: "new", parentId: null };
        });
        const changes: SyncChange[] = page.map((value) => ({ cursor: 0, kind: "row", rowId: value.id, value, conflict: false }));
        if (pick(3) === 0) changes.push({ cursor: 0, kind: "head", rowId: "", value: pick(2) ? leaf : any(), conflict: false });
        const head = changes.find((change) => change.kind === "head");
        const moving = affected(db, rows, page, leaf);
        const before = Boolean(head && head.value !== leaf) || moving.some((id) => path.has(id));
        const told = syncPathChanged(db, "t", changes);
        if (Array.isArray(told)) asked++;
        if (before) changed++;
        expect(Array.isArray(told) ? onActivePath(db, "t", told) : told, `tree ${seed}`).toBe(before);
        expect(onActivePath(db, "t", moving), `tree ${seed}`).toBe(moving.some((id) => path.has(id)));
        expect(noticesOnPath(db, "t").length > 0, `tree ${seed}`).toBe(walked.noticed(db));
        const target = any();
        expect(pathHolds(db, "t", leaf, new Set([target])) ?? path.has(target), `tree ${seed}`).toBe(path.has(target));
      }
      expect(changed).toBeGreaterThan(trees / 10);
      expect(changed).toBeLessThan(trees);
      expect(asked > 0).toBe(size > PATH_ROWS);
    });
  }

  it("finds the loops of a page and the lines it cuts off as a walk of every row does", () => {
    let loops = 0, whole = 0, cut = 0;
    for (let seed = 1; seed <= 3_000; seed++) {
      const pick = random(seed);
      const { db, rows, any } = tree(pick, seed % 50 ? 14 : 300);
      const stored = new Map(rows.map((row) => [row.id, row]));
      const parents: Record<string, string | null> = {};
      const above = (id: string) => Object.hasOwn(parents, id) ? parents[id]! : stored.get(id)?.parentId ?? null;
      const way = (from: string | null, up: (id: string) => string | null) => {
        const passed = new Set<string>();
        for (let at = from; at && !passed.has(at); at = up(at)) passed.add(at);
        return passed;
      };
      const looped = (id: string) => { const up = above(id); return Boolean(up) && way(up, above).has(id); };
      if (rows.some((row) => looped(row.id))) continue;
      // SAFETY: active_leaf_id is a nullable TEXT column.
      const leaf = db.prepare("SELECT active_leaf_id AS id FROM thread_state").get()?.id as string | null ?? null;
      const shown = way(leaf, above);
      if (pick(3) === 0) parents[`absent${pick(3)}`] = any();
      if (pick(3) === 0) parents.new0 = any();
      for (let left = 1 + pick(4); left; left--) {
        const row = rows[pick(Math.max(rows.length, 1))];
        // a notice is this PC's own, no other PC puts it elsewhere
        if (row && row.kind !== "activity") parents[row.id] = pick(5) ? any() : pick(2) ? "new0" : null;
      }
      const read = rowReader(db, "t");
      const finder = loopFinder(db, "t", read, parents);
      finder.look();
      for (const id of Object.keys(parents)) {
        expect(way(parents[id]!, finder.up).has(id), `tree ${seed}, ${id}`).toBe(looped(id));
        if (looped(id)) loops++;
      }
      if (Object.keys(parents).some(looped)) continue;
      const moved = Object.keys(parents).flatMap((id) => { const from = stored.get(id)?.parentId; return from && from !== parents[id] ? [{ id, from }] : []; });
      const now = way(leaf, above);
      const lost = [...shown].some((id) => !now.has(id));
      if (lost) cut++;
      if (!moved.length || !moved.every(({ id, from }) => staysAbove(db, "t", leaf, id, from, parents, read))) continue;
      expect(lost, `tree ${seed}`).toBe(false);
      whole++;
    }
    expect(Math.min(loops, whole, cut)).toBeGreaterThan(100);
  });

  it("ranks two heads as counting every row under each did, while the chat grows and is edited", () => {
    const signs = new Set<number>();
    for (let seed = 1; seed <= 1_500; seed++) {
      const pick = random(seed);
      const size = seed % 50 ? 4 + pick(20) : 700;
      const db = new DatabaseSync(":memory:");
      open.push(db);
      // one row of a chat can have a version, and a parent, from each PC
      db.exec("CREATE TABLE kept (id TEXT, writer INTEGER, parent TEXT, PRIMARY KEY (id, writer))");
      const put = db.prepare("INSERT OR REPLACE INTO kept VALUES (?, ?, ?)");
      const parents = db.prepare("SELECT DISTINCT parent FROM kept WHERE id = ? AND parent IS NOT NULL ORDER BY parent");
      const parentsOf = (id: string) => parents.all(id).map((row) => String(row.parent));
      const under = db.prepare("WITH RECURSIVE ancestry(id) AS (SELECT ? UNION SELECT k.parent FROM ancestry a JOIN kept k ON k.id = a.id) SELECT COUNT(id) AS n FROM ancestry");
      const depths = new Map<string, number>();
      const compare = (a: string, b: string) => {
        const before = Math.sign(Number(under.get(a)!.n) - Number(under.get(b)!.n));
        signs.add(before);
        expect(Math.sign(depthLead(a, b, parentsOf, depths)), `tree ${seed}: ${a}, ${b}`).toBe(before);
      };
      for (let i = 0; i < size; i++) {
        const roll = pick(30);
        const parent = roll === 0 ? null : roll === 1 ? `absent${pick(3)}` : roll === 2 ? `r${pick(size)}` : !i ? null : roll < 8 ? `r${pick(i)}` : `r${Math.max(0, i - 1 - pick(2))}`;
        const id = pick(12) ? `r${i}` : `r${pick(i + 1)}`;
        const had = parentsOf(id);
        put.run(id, pick(10) ? 0 : 1, parent);
        // the engine clears the kept depths when a row it knew gets other parents
        if (JSON.stringify(parentsOf(id)) !== JSON.stringify(had)) depths.clear();
        if (pick(4) === 0) compare(`r${i}`, `r${pick(i + 2)}`);
      }
      for (let i = 0; i < 4; i++) compare(`r${pick(size)}`, `r${pick(size)}`);
    }
    expect(signs).toEqual(new Set([-1, 0, 1]));
  });
});
