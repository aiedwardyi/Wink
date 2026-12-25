// The words of all chats as three-letter pieces, in a file of its own. Only a helper: a search scans what it lacks, and it can be deleted at any time.
import { closeSync, existsSync, openSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

/** Rows per block, by rowid; the triggers in message-db.ts forget a whole block, as `rowid >> 12`. */
export const BLOCK_ROWS = 4096;
/** Raise it when searchBlockRows (message-db.ts) reads other words from the same row, or a file built before misses hits. */
const FORMAT = 2;

export const searchIndexFile = (messagesFile: string) => join(dirname(messagesFile), "search-index.db");

type Place = { row: number; at: number };
export type FoundRow = Place & { thread_id: string; text: number };
/** `words` is what a search may match in the row; `flat` rows name no parent and follow the row stored before them. */
export type BlockRow = Place & { text: boolean; words: string; thread: string; id: string; parent: string | null; flat: boolean };

export function removeSearchIndex(file: string): void {
  // first: a journal left beside a new file would be played into it
  rmSync(`${file}-journal`, { force: true });
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
  rmSync(file, { force: true });
}

export const indexBusy = (error: unknown) => error instanceof Error && "errcode" in error && Number(error.errcode) % 256 === 5;

/** The file to write, made new when it is missing, damaged or of another format. */
export function openSearchIndex(file: string): DatabaseSync {
  const open = () => {
    closeSync(openSync(file, "a", 0o600));
    const db = new DatabaseSync(file, { timeout: 5_000 });
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON");
      const format = db.prepare("PRAGMA user_version").get()!.user_version;
      if (!format) db.exec(`BEGIN; CREATE TABLE blocks (block INTEGER PRIMARY KEY, stamp TEXT NOT NULL, text_at, tool_at, texts BLOB NOT NULL, chains TEXT NOT NULL, ats BLOB NOT NULL); PRAGMA user_version = ${FORMAT}; COMMIT`);
      else if (format !== FORMAT) throw new Error("another format");
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  };
  try {
    return open();
  } catch (error) {
    if (indexBusy(error)) throw error;
    removeSearchIndex(file);
    return open();
  }
}

function drop(db: DatabaseSync, blocks: readonly number[]): void {
  db.exec("BEGIN IMMEDIATE");
  for (const block of blocks) {
    db.exec(`DROP TABLE IF EXISTS b${block}`);
    db.prepare("DELETE FROM blocks WHERE block = ?").run(block);
  }
  db.exec("COMMIT");
}

/** False when a writer owns the file or a reader still pins its old pages. */
export function dropSearchBlock(file: string, block: number): boolean {
  if (!existsSync(file)) return true;
  let db: DatabaseSync | undefined;
  let damaged = false;
  try {
    db = new DatabaseSync(file);
    // waiting for the disk took 40 to 110 ms on the thread that serves the app; checkSearchIndex finds what a power cut tears
    db.exec("PRAGMA secure_delete = ON; PRAGMA synchronous = OFF");
    drop(db, [block]);
  } catch (error) {
    if (indexBusy(error)) return false;
    damaged = true;
  } finally {
    db?.close();
  }
  try {
    if (damaged) removeSearchIndex(file);
  } catch (error) {
    console.warn("search index: could not delete the damaged file", error);
  }
  return !existsSync(`${file}-wal`);
}

function stampsOf(db: DatabaseSync, table: string): Map<number, string> {
  return new Map(db.prepare(`SELECT block, stamp FROM ${table}`).all().map((row) => [Number(row.block), String(row.stamp)]));
}

/** The blocks below the newest row's: that one still fills, so a search scans it. */
export function fullBlocks(messages: DatabaseSync): number {
  return Math.floor(Number(messages.prepare("SELECT max(rowid) AS newest FROM messages").get()!.newest ?? 0) / BLOCK_ROWS);
}

/** Deletes a file whose pages no longer fit together. */
export function checkSearchIndex(file: string): void {
  if (!existsSync(file)) return;
  let whole = false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
    whole = db.prepare("PRAGMA quick_check(1)").get()!.quick_check === "ok";
  } catch (error) {
    if (indexBusy(error)) throw error;
    // not a database any more
  } finally {
    db?.close();
  }
  if (!whole) removeSearchIndex(file);
}

/** Drops every block whose rows changed since it was built, and returns the full blocks the file lacks. */
export function sweepSearchIndex(db: DatabaseSync, messages: DatabaseSync): number[] {
  const built = stampsOf(db, "blocks");
  const stamps = stampsOf(messages, "search_blocks");
  const gone = [...built].filter(([block, stamp]) => stamps.get(block) !== stamp).map(([block]) => block);
  if (gone.length) drop(db, gone);
  for (const block of gone) built.delete(block);
  return Array.from({ length: fullBlocks(messages) }, (_, block) => block).filter((block) => !built.has(block));
}

const piece = (a: number, b: number, c: number) => (a * 65536 + b) * 65536 + c;

/** The rows that do not follow the row stored before them in their chat, or are its first here. */
function* chainStarts(rows: Iterable<Pick<BlockRow, "row" | "thread" | "id" | "parent" | "flat">>): Generator<{ thread: string; row: number }> {
  const before = new Map<string, string>();
  for (const { row, thread, id, parent, flat } of rows) {
    const last = before.get(thread);
    if (last === undefined || (!flat && parent !== last)) yield { thread, row };
    before.set(thread, id);
  }
}

export function addSearchBlock(db: DatabaseSync, block: number, stamp: string, rows: readonly BlockRow[]): void {
  const pieces = new Map<number, number[]>();
  const texts = new Uint16Array(BLOCK_ROWS / 16);
  const ats = new Float64Array(BLOCK_ROWS);
  const newest: { text: number | null; tool: number | null } = { text: null, tool: null };
  for (const { row, at, text, words } of rows) {
    if (!words) continue;
    const offset = row % BLOCK_ROWS;
    const kind = text ? "text" : "tool";
    ats[offset] = at;
    newest[kind] = Math.max(newest[kind] ?? at, at);
    if (text) texts[offset >> 4]! |= 1 << (offset & 15);
    // two empty letters past the end, so words of one and two letters begin a piece too
    let a = words.charCodeAt(0);
    let b = words.charCodeAt(1) || 0;
    for (let i = 2; i < words.length + 2; i++) {
      const c = words.charCodeAt(i) || 0;
      const key = piece(a, b, c);
      const list = pieces.get(key);
      if (!list) pieces.set(key, [offset]);
      else if (list.at(-1) !== offset) list.push(offset);
      a = b;
      b = c;
    }
  }
  const chains: Record<string, number[]> = Object.create(null);
  for (const { thread, row } of chainStarts(rows)) (chains[thread] ??= []).push(row % BLOCK_ROWS);
  const bytes = (values: Uint16Array | Float64Array) => new Uint8Array(values.buffer);
  db.exec(`BEGIN IMMEDIATE; DROP TABLE IF EXISTS b${block}; CREATE TABLE b${block} (piece INTEGER PRIMARY KEY, rows BLOB NOT NULL)`);
  const insert = db.prepare(`INSERT INTO b${block} VALUES (?, ?)`);
  for (const key of Float64Array.from(pieces.keys()).sort()) {
    const offsets = pieces.get(key)!;
    let list = Uint16Array.from(offsets);
    // a list as long as the bit per row, or longer, is stored as those bits
    if (list.length >= texts.length) {
      list = new Uint16Array(texts.length);
      for (const offset of offsets) list[offset >> 4]! |= 1 << (offset & 15);
    }
    insert.run(key, bytes(list));
  }
  db.prepare("INSERT OR REPLACE INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?)").run(block, stamp, newest.text, newest.tool, bytes(texts), JSON.stringify(chains), bytes(ats));
  db.exec("COMMIT");
}

function startsOf(chains: string, threadId: string): number[] {
  // SAFETY: addSearchBlock wrote this column: each chat's first offsets.
  const stored = JSON.parse(chains) as Record<string, number[]>;
  return Object.hasOwn(stored, threadId) ? stored[threadId]! : [];
}

const words16 = (blob: SQLOutputValue | undefined) => {
  // SAFETY: this file's BLOB columns hold what addSearchBlock wrote; the copy starts aligned.
  return new Uint16Array((blob as Uint8Array).slice().buffer);
};

function addRows(bits: Uint16Array, list: Uint16Array): Uint16Array {
  if (list.length === bits.length) for (let i = 0; i < bits.length; i++) bits[i]! |= list[i]!;
  else for (const offset of list) bits[offset >> 4]! |= 1 << (offset & 15);
  return bits;
}

/** Newest first; of two rows at one time the later stored. */
const newestFirst = (a: Place, b: Place) => b.at - a.at || b.row - a.row;

export class IndexNotReady extends Error {}

/** One search's view of the file and of messages.db, both as they stood when it opened. */
export class SearchIndex {
  private readonly db: DatabaseSync;
  private readonly messages: DatabaseSync;
  private readonly blocks: Array<{ block: number; text: number | null; tool: number | null }>;
  private readonly full: number;
  private readonly held = new Map<number, Uint16Array | undefined>();

  constructor(file: string, messages: DatabaseSync) {
    this.messages = messages;
    this.db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
    try {
      const format = this.db.prepare("PRAGMA user_version").get()!.user_version;
      if (!format) throw new IndexNotReady();
      if (format !== FORMAT) throw new Error("another format");
      // the file's blocks first, then the stamps: a row changed in between has no stamp any more
      this.db.exec("BEGIN");
      const built = this.db.prepare("SELECT block, stamp, text_at, tool_at FROM blocks").all();
      messages.exec("BEGIN");
      const stamps = stampsOf(messages, "search_blocks");
      this.full = fullBlocks(messages);
      // SAFETY: text_at and tool_at hold a number or NULL.
      this.blocks = built.filter((row) => Number(row.block) < this.full && stamps.get(Number(row.block)) === row.stamp)
        .map((row) => ({ block: Number(row.block), text: row.text_at as number | null, tool: row.tool_at as number | null }));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    if (this.messages.isTransaction) this.messages.exec("COMMIT");
    this.db.close();
  }

  /** The rowids no block here covers, as [from, to). */
  private gaps(): Array<[number, number]> {
    const gaps: Array<[number, number]> = [];
    let from = 0;
    for (const block of this.blocks.map((entry) => entry.block).sort((a, b) => a - b)) {
      if (block * BLOCK_ROWS > from) gaps.push([from, block * BLOCK_ROWS]);
      from = (block + 1) * BLOCK_ROWS;
    }
    return [...gaps, [from, Number.MAX_SAFE_INTEGER]];
  }

  /** The offsets of the rows that can hold `needle`: each does hold its pieces, though maybe apart. */
  private holding(block: number, needle: string): Uint16Array | undefined {
    const code = (at: number) => needle.charCodeAt(at) || 0;
    if (needle.length < 3) {
      const first = piece(code(0), code(1), 0);
      const bits = new Uint16Array(BLOCK_ROWS / 16);
      const lists = this.db.prepare(`SELECT rows FROM b${block} WHERE piece BETWEEN ? AND ?`);
      for (const { rows } of lists.all(first, first + (needle.length === 2 ? 65536 : 65536 ** 2) - 1)) addRows(bits, words16(rows));
      return bits;
    }
    const list = this.db.prepare(`SELECT rows FROM b${block} WHERE piece = ?`);
    let bits: Uint16Array | undefined;
    for (let at = 0; at + 3 <= needle.length; at++) {
      const found = list.get(piece(code(at), code(at + 1), code(at + 2)));
      if (!found) return undefined;
      const rows = addRows(new Uint16Array(BLOCK_ROWS / 16), words16(found.rows));
      if (bits) for (let i = 0; i < rows.length; i++) rows[i]! &= bits[i]!;
      if (!rows.some(Boolean)) return undefined;
      bits = rows;
    }
    return bits;
  }

  private places(block: number, needle: string, text: boolean): Place[] {
    // asked once for the texts and once for the tools
    if (!this.held.has(block)) this.held.set(block, this.holding(block, needle));
    const bits = this.held.get(block);
    if (!bits?.some(Boolean)) return [];
    const { texts, ats } = this.db.prepare("SELECT texts, ats FROM blocks WHERE block = ?").get(block)!;
    const kinds = words16(texts);
    // SAFETY: as in words16.
    const at = new Float64Array((ats as Uint8Array).slice().buffer);
    const places: Place[] = [];
    for (let i = 0; i < bits.length; i++) {
      for (let left = bits[i]! & (text ? kinds[i]! : ~kinds[i]!); left; left &= left - 1) {
        const offset = i * 16 + 31 - Math.clz32(left & -left);
        places.push({ row: block * BLOCK_ROWS + offset, at: at[offset]! });
      }
    }
    return places.sort(newestFirst);
  }

  /** The rows the whole scan gives, in its order: text before tools, newest first. `scan` runs it over the rowids no block covers, `check` tests one row. */
  * hits(needle: string, scan: (from: number, to: number) => Iterator<FoundRow>, check: (row: number) => FoundRow | undefined): Generator<FoundRow> {
    const scans = this.gaps().map(([from, to]) => {
      const rows = scan(from, to);
      return { rows, head: rows.next() };
    });
    for (const text of [true, false]) {
      const kind = text ? "text" : "tool";
      const later = this.blocks.filter((entry) => entry[kind] !== null).sort((a, b) => a[kind]! - b[kind]!);
      const open: Array<{ places: Place[]; next: number }> = [];
      for (;;) {
        let best: Place | undefined;
        let from: (typeof open)[number] | (typeof scans)[number] | undefined;
        for (const source of [...scans, ...open]) {
          const head = "places" in source ? source.places[source.next] : source.head.done || Boolean(source.head.value.text) !== text ? undefined : source.head.value;
          if (head && (!best || newestFirst(head, best) < 0)) [best, from] = [head, source];
        }
        const block = later.at(-1);
        if (block && (!best || block[kind]! >= best.at)) {
          later.pop();
          const places = this.places(block.block, needle, text);
          if (places.length) open.push({ places, next: 0 });
          continue;
        }
        if (!best || !from) break;
        if ("places" in from) {
          from.next++;
          const found = check(best.row);
          if (found) yield found;
        } else {
          if (!from.head.done) yield from.head.value;
          from.head = from.rows.next();
        }
      }
    }
  }

  /** Which of `ids` the path up from `head` holds, as activePathIdsOn walks it but a run of rows at a time; undefined while a full block is missing. */
  onPath(threadId: string, head: string, ids: readonly string[]): string[] | undefined {
    if (this.blocks.length < this.full) return undefined;
    const { messages } = this;
    const byId = messages.prepare("SELECT rowid AS row FROM messages WHERE thread_id = ? AND id = ?");
    const place = (found: ReturnType<typeof byId.get>) => (found ? Number(found.row) : undefined);
    const rowOf = (id: string) => place(byId.get(threadId, id));
    const parentOf = messages.prepare("SELECT json_extract(json, '$.parentId') AS parent, json_type(json, '$.parentId') IS NULL AS flat FROM messages WHERE rowid = ?");
    const previous = messages.prepare("SELECT rowid AS row FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1");
    const chains = this.db.prepare("SELECT chains FROM blocks WHERE block = ?");
    const tail = this.full * BLOCK_ROWS;
    const tailRows = () => messages.prepare(
      "SELECT rowid AS row, id, json_extract(json, '$.parentId') AS parent, json_type(json, '$.parentId') IS NULL AS flat FROM messages WHERE thread_id = ? AND rowid >= ? ORDER BY rowid",
    ).all(threadId, tail).map((row) => ({ row: Number(row.row), thread: threadId, id: String(row.id), parent: row.parent === null ? null : String(row.parent), flat: row.flat === 1 }));
    const starts = new Map<number, number[]>();
    const startsIn = (block: number) => {
      let rows = starts.get(block);
      if (!rows) {
        rows = block >= this.full ? Array.from(chainStarts(tailRows()), ({ row }) => row)
          : startsOf(String(chains.get(block)!.chains), threadId).map((offset) => block * BLOCK_ROWS + offset);
        starts.set(block, rows);
      }
      return rows;
    };
    const asked = new Map(ids.map((id) => [id, rowOf(id)]));
    const on = new Set<string>();
    const seen = new Set<number>();
    for (let row = rowOf(head); row !== undefined && on.size < asked.size;) {
      const last = row;
      const start = startsIn(Math.min(Math.floor(row / BLOCK_ROWS), this.full)).findLast((first) => first <= last);
      if (start === undefined) return undefined;
      for (const [id, place] of asked) if (place !== undefined && place >= start && place <= last) on.add(id);
      if (seen.has(start)) break;
      seen.add(start);
      const { parent, flat } = parentOf.get(start)!;
      row = flat ? place(previous.get(threadId, start)) : parent ? rowOf(String(parent)) : undefined;
    }
    return [...on];
  }
}
