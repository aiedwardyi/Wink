import type { Message } from "./store.ts";

// Loaded transcripts, least recently used first; one budget over their stored size, since a 237k-row chat holds ~146 MB.
/** Stored JSON chars; the heap holds ~1.45x that (Wink: 108M chars, 146 MB; Pokkey: 61M, 85 MB), so about 175 MB. */
export const THREAD_CACHE_CHARS = 120 * 2 ** 20;
/** Turns and panes go back to the chats they just used; evicting those would reload a big chat on the next send. */
const KEEP_NEWEST = 2;

/** A row's share of the budget, in the units readThread counts. */
export const rowChars = (message: Message): number => JSON.stringify(message).length;

export interface ThreadState {
  readonly messages: readonly Message[];
  activeLeafId: string | null;
  path?: { leafId: string | null; rows: Message[] };
}

/** Launch and permission rows in branch order, shared by plans on the same path. */
export const workerEventsByPath = new WeakMap<readonly Message[], readonly Message[]>();

/** A join often moves a block from one end of a chat to the other. Index from both ends only as far as needed. */
export const rowPlaces = new WeakMap<readonly Message[], { places: Map<string, number>; length: number; first: number; last: number }>();

// Room views show every row. Only the slots on the merged path change order.
export function orderRoomRows(messages: Message[], leaf: string | null): void {
  const byId = new Map(messages.map((row) => [row.id, row]));
  const path: Message[] = [];
  for (let id = leaf; id; ) {
    const row = byId.get(id);
    if (!row) return;
    byId.delete(id);
    path.push(row);
    id = row.parentId ?? null;
  }
  for (let i = 0; i < messages.length; i++) {
    if (!byId.has(messages[i]!.id)) messages[i] = path.pop()!;
  }
}

/** A detached array can change without a store write. Drop its index on the first edit. */
export function mutableWorkerPath(rows: Message[], source: readonly Message[] = rows) {
  const events = workerEventsByPath.get(source);
  if (!events) return rows;
  const path: Message[] = new Proxy(rows, {
    defineProperty(target, key, descriptor) {
      workerEventsByPath.delete(path);
      return Reflect.defineProperty(target, key, descriptor);
    },
    deleteProperty(target, key) {
      workerEventsByPath.delete(path);
      return Reflect.deleteProperty(target, key);
    },
  });
  if (source === rows) workerEventsByPath.delete(rows);
  workerEventsByPath.set(path, events);
  return path;
}

type Entry = { state: ThreadState; chars: number };

/** Rows change only through push/put/reset here, so every write is weighed. */
export class ThreadCache {
  private entries = new Map<string, Entry>();
  private chars: number;
  /** Threads a running turn writes to; never evicted. */
  private busy: () => ReadonlySet<string>;

  constructor(chars: number, busy: () => ReadonlySet<string>) {
    this.chars = chars;
    this.busy = busy;
  }

  /** A use: the thread becomes the newest. */
  get(threadId: string): ThreadState | undefined {
    const entry = this.entries.get(threadId);
    if (!entry) return undefined;
    this.entries.delete(threadId);
    this.entries.set(threadId, entry);
    return entry.state;
  }

  /** A look that is not a use. */
  peek(threadId: string): ThreadState | undefined {
    return this.entries.get(threadId)?.state;
  }

  has(threadId: string): boolean {
    return this.entries.has(threadId);
  }

  delete(threadId: string): void {
    this.entries.delete(threadId);
  }

  /** A loaded thread, as the newest; `chars` is its stored size. */
  set(threadId: string, state: ThreadState, chars: number): void {
    this.entries.delete(threadId);
    this.entries.set(threadId, { state, chars });
    this.trim();
  }

  /** A warmed thread, kept only in spare room and as the least recent, so warming never pushes out a chat in use. */
  offer(threadId: string, state: ThreadState, chars: number): boolean {
    if (this.entries.has(threadId) || this.total() + chars > this.chars) return false;
    this.entries = new Map([[threadId, { state, chars }], ...this.entries]);
    return true;
  }

  push(threadId: string, message: Message): void {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    // activePath can extend its last path by a child of its leaf; any other row may be an ancestor it was missing
    if (entry.state.path?.leafId !== (message.parentId ?? null)) entry.state.path = undefined;
    (entry.state.messages as Message[]).push(message);
    entry.chars += rowChars(message);
    this.trim();
  }

  /** Undoes a push whose write failed. */
  pop(threadId: string): void {
    const entry = this.entries.get(threadId);
    if (entry) rowPlaces.delete(entry.state.messages);
    const message = entry && this.rows(entry).pop();
    if (message) entry.chars -= rowChars(message);
  }

  put(threadId: string, index: number, message: Message): void {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    if (entry.state.messages[index]!.id !== message.id) rowPlaces.delete(entry.state.messages);
    entry.chars += rowChars(message) - rowChars(entry.state.messages[index]!);
    this.rows(entry)[index] = message;
    this.trim();
  }

  reset(threadId: string, messages: Message[]): void {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    const rows = this.rows(entry);
    rowPlaces.delete(rows);
    rows.length = 0;
    for (const message of messages) rows.push(message);
    entry.chars = messages.reduce((sum, message) => sum + rowChars(message), 0);
    this.trim();
  }

  private rows(entry: Entry): Message[] {
    entry.state.path = undefined;
    // SAFETY: cached arrays are plain arrays; readonly only keeps writers outside the cache from skipping the weighing.
    return entry.state.messages as Message[];
  }

  /** The newest chat over the whole budget, held outside it: it can never fit, and dropping the open one re-reads every row next touch. */
  private outside(): string | undefined {
    let outside: string | undefined;
    for (const [id, entry] of this.entries) if (entry.chars > this.chars) outside = id;
    return outside;
  }

  private total(outside = this.outside()): number {
    let total = 0;
    for (const [id, entry] of this.entries) if (id !== outside) total += entry.chars;
    return total;
  }

  trim(): void {
    const outside = this.outside();
    let total = this.total(outside);
    if (total <= this.chars) return;
    const keep = new Set([...this.entries.keys()].slice(-KEEP_NEWEST));
    const busy = this.busy();
    for (const [id, entry] of this.entries) {
      if (total <= this.chars) break;
      if (keep.has(id) || busy.has(id) || id === outside) continue;
      this.entries.delete(id);
      total -= entry.chars;
    }
  }
}
