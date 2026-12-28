import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import type { Message, OptionCardData } from "./store.ts";
import type { ThreadRowPage } from "./message-db.ts";
import type { MigrationCrash, MigrationProgress } from "./thread-sync-v2-migration.ts";

export const THREAD_SYNC_V2_HEAD_BYTES = 512 * 1024;
export const DRIVE_HEAD_COPY = /^head\.drive-([a-f0-9]{32})\.json$/;
/** Another writer's updates, handed on in this PC's own folder: that writer, first and last update. */
export const SYNC_RELAY_FILE = /^from-([A-Za-z0-9][A-Za-z0-9._-]{0,95})-([1-9]\d*)-([1-9]\d*)\.json\.gz$/;
export type SyncSeen = Record<string, number>;
export type SyncKind = "row" | "metadata" | "head" | "delete";
export type SealCrash = "before-publish" | "after-publish" | "after-journal" | "after-trim";

export interface SyncScope {
  botSyncId: string;
  threadId: string;
}

export interface SyncVersion {
  seq: number;
  seen: SyncSeen;
  kind: SyncKind;
  rowId: string;
  baseStamp: string | null;
  value: unknown;
  origin?: string;
  legacy?: { sourceHash: string; stamp?: string; source?: "main" | "conflict" };
}

export interface SyncFragment extends Omit<SyncVersion, "kind" | "value"> {
  kind: "fragment";
  value: { firstSeq: number; index: number; count: number; hash: string; data: string };
}

export type SyncPacket = SyncVersion | SyncFragment;

export interface SyncHead {
  v: 2;
  threadId: string;
  writerId: string;
  generation: number;
  sealedThrough: number;
  firstSeq: number;
  lastSeq: number;
  seen: SyncSeen;
  versions: SyncPacket[];
}

export type SyncMutation =
  | { kind: "row"; value: Message; origin?: string }
  | { kind: "metadata"; value: { title: string; createdAt: number } }
  | { kind: "head"; value: string | null }
  | { kind: "delete"; value: { deletedAt: number } };

export type SyncRecovery = SyncMutation & { legacy: NonNullable<SyncVersion["legacy"]> };

export interface SyncOptions {
  folder: string;
  dataDir: string;
  deviceId: string;
  headBytes?: number;
  staged?: boolean;
}

export interface SyncGap {
  writer: string;
  first: number;
  last: number;
}

export interface SyncApplyResult {
  applied: number;
  rowsTouched: number;
  sqlRowsTouched: number;
  conflicts: number;
  quarantined: number;
  rejected: number;
  heads?: Array<{ path: string; hash: string; writer: string; lastSeq: number; seen: SyncSeen; older?: boolean; refused?: boolean }>;
  /** The updates of each writer the folder holds, as first and last pairs; only a pull sets it. */
  held?: Record<string, Array<[number, number]>>;
  /** The updates of each other writer those build on, whether the folder holds them or not. */
  named?: SyncSeen;
}

export interface SyncFlushResult {
  bytesWritten: number;
  headBytes: number;
  segments: number;
  sealedThrough: number;
}

export interface SyncVariant {
  writerId: string;
  version: SyncVersion;
}

export interface SyncState {
  writerId: string;
  seen: SyncSeen;
  deleted: boolean;
  deleteConflicts: number;
  quarantined: number;
  outbox: number;
}

export interface SyncChange {
  cursor: number;
  kind: SyncKind;
  rowId: string;
  value: unknown;
  conflict: boolean;
  choicesMerged?: true;
}

export interface SyncPlacement {
  rows: Array<Partial<Message> & { id: string; parentId: string | null }>;
  end?: string;
  leaf: string | null;
  shown: Set<string>;
}

export interface SyncMovePage {
  changes: SyncChange[];
  moved: Array<{ id: string; from: string }>;
  parents: Record<string, string | null>;
}

export interface SyncResolutions {
  rows: Array<{ message: Message; origin?: string }>;
  end?: string;
}

export type SettledQuestions = Map<string, { card: OptionCardData; reply?: string }>;

/** This PC's branch that another PC's head hid; with neither reason it can join, if it also began soon after a wake. */
/** `line` is the newest line a person typed here that `end` hides, `lines` how many, `by` the PC whose line shows in their place. */
export interface SyncUnseen { ends: Array<{ end: string; fork?: string; line?: string; lines?: number; by?: string }> }

/** An end taken off the screen, and where it left the line that showed at the last look. */
export interface SyncHiddenEnd { end: string; fresh: boolean; fork?: string }

export interface SyncSplit {
  first: Message;
  tip: string;
  missed: number;
  reason?: string;
  /** Counts only for a branch inside the wake window, which the server thread knows. */
  lateReason?: string;
  /** Only for a branch from the old format, which no head leads to: where the chat goes on if it can't join. */
  end?: string;
}

export interface SyncMergeRow {
  message: Message;
  oldParent: string | null;
  origin?: string;
}

/** What the look for lines off the path found: `lines` come back with `merge`, ends of tool steps only (`tools`) and ends that share no row with the path (`apart`) stay. */
export interface SyncLeftLines {
  merge?: SyncMerge;
  lines: number;
  tools: number;
  apart: number;
}

export interface SyncMerge {
  rows: SyncMergeRow[];
  tip: string;
  /** The other ends the path to `tip` holds. */
  ends: string[];
}

export type SyncRequest =
  | { method: "commit"; args: [SyncScope, SyncMutation[], ("before-commit" | "after-commit")?] }
  | { method: "recover"; args: [SyncScope, SyncRecovery[], ("before-commit" | "after-commit")?] }
  | { method: "flush"; args: [SyncScope, SealCrash?, number?] }
  | { method: "pull" | "state" | "lookHeads"; args: [SyncScope] }
  | { method: "more"; args: [] }
  | { method: "relay"; args: [SyncScope, SyncGap[]] }
  | { method: "scan"; args: [string, number, number] }
  | { method: "variants"; args: [SyncScope, SyncKind, string] }
  | { method: "changes"; args: [SyncScope, number, number] }
  | { method: "settledQuestions"; args: [SyncScope, number] }
  | { method: "threads"; args: [string] }
  | { method: "onPath"; args: [string, string[]] }
  | { method: "offPath"; args: [string, string | null, string[]] }
  | { method: "split"; args: [SyncScope, string, string] }
  | { method: "unseen"; args: [SyncScope, string | null, SyncHiddenEnd[], (string | null)?] }
  | { method: "merge"; args: [SyncScope, string, string[], string | null] }
  | { method: "alongside"; args: [SyncScope, SyncMovePage] }
  | { method: "conflicts"; args: [SyncScope, number, number, string | null] }
  | { method: "leftLines"; args: [SyncScope, string | null] }
  | { method: "legacyThreads"; args: [string] }
  | { method: "migrate"; args: [SyncScope, MigrationCrash?, boolean?, Record<string, string>?] }
  | { method: "close"; args: [] };

type SyncResponse = SyncApplyResult | SyncFlushResult | ThreadRowPage | SyncVariant[] | SyncState | SyncChange[] | SettledQuestions | MigrationProgress | SyncSplit | SyncUnseen | SyncMerge | SyncPlacement | SyncResolutions | SyncLeftLines | string[] | boolean | undefined;

export class ThreadSyncV2 {
  private worker: Worker;
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: SyncResponse) => void; reject: (error: Error) => void }>();
  private failure: Error | null = null;
  private exited: Promise<void>;

  constructor(options: SyncOptions) {
    const source = new URL("./thread-sync-v2-worker.ts", import.meta.url);
    const worker = existsSync(source) ? source : new URL("./thread-sync-v2-worker.js", import.meta.url);
    this.worker = new Worker(worker, {
      workerData: options,
      env: { ...process.env, OMB_DATA_DIR: options.dataDir },
      execArgv: worker.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [],
      resourceLimits: { maxYoungGenerationSizeMb: 4 },
    });
    this.worker.on("message", ({ id, value, error, more }: { id: number; value: SyncResponse; error?: string; more?: boolean }) => {
      // A staged chat rejoins the worker queue between files so a send in another chat gets through.
      if (more) return this.worker.postMessage({ id, method: "more", args: [] });
      const pending = this.pending.get(id);
      this.pending.delete(id);
      if (error) pending?.reject(new Error(error));
      else pending?.resolve(value);
    });
    this.worker.on("error", (error) => this.fail(error instanceof Error ? error : new Error(String(error))));
    this.exited = new Promise((resolve) => this.worker.on("exit", (code) => {
      this.fail(new Error(`Sync worker exited (${code})`));
      resolve();
    }));
  }

  private fail(error: Error): void {
    this.failure = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private request<T extends SyncResponse>(request: SyncRequest): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      // SAFETY: The private callers pair each worker method with its response type.
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker.postMessage({ id, ...request });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  commit(scope: SyncScope, mutations: SyncMutation[], crash?: "before-commit" | "after-commit"): Promise<SyncApplyResult> {
    if (mutations.length > 128) return Promise.reject(new Error("Sync batches are limited to 128 changes"));
    return this.request({ method: "commit", args: [scope, mutations, crash] });
  }

  flush(scope: SyncScope, crash?: SealCrash, through?: number): Promise<SyncFlushResult> {
    return this.request({ method: "flush", args: [scope, crash, through] });
  }

  recover(scope: SyncScope, mutations: SyncRecovery[], crash?: "before-commit" | "after-commit"): Promise<SyncApplyResult> {
    return this.request({ method: "recover", args: [scope, mutations, crash] });
  }

  pull(scope: SyncScope): Promise<SyncApplyResult> {
    return this.request({ method: "pull", args: [scope] });
  }

  /** Writes other writers' updates the folder lacks into this PC's own folder. */
  relay(scope: SyncScope, gaps: SyncGap[]): Promise<undefined> {
    return this.request({ method: "relay", args: [scope, gaps] });
  }

  scan(threadId: string, after = 0, limit = 256): Promise<ThreadRowPage> {
    return this.request({ method: "scan", args: [threadId, after, limit] });
  }

  variants(scope: SyncScope, kind: SyncKind, rowId = ""): Promise<SyncVariant[]> {
    return this.request({ method: "variants", args: [scope, kind, rowId] });
  }

  lookHeads(scope: SyncScope): Promise<undefined> {
    return this.request({ method: "lookHeads", args: [scope] });
  }

  state(scope: SyncScope): Promise<SyncState> {
    return this.request({ method: "state", args: [scope] });
  }

  changes(scope: SyncScope, after = 0, limit = 128): Promise<SyncChange[]> {
    return this.request({ method: "changes", args: [scope, after, limit] });
  }

  settledQuestions(scope: SyncScope, after: number): Promise<SettledQuestions> {
    return this.request({ method: "settledQuestions", args: [scope, after] });
  }

  threads(botSyncId: string): Promise<string[]> {
    return this.request({ method: "threads", args: [botSyncId] });
  }

  /** Whether the active path holds one of these rows. */
  onPath(threadId: string, ids: string[]): Promise<boolean> {
    return this.request({ method: "onPath", args: [threadId, ids] });
  }

  /** Which of these rows the path up from `leaf` does not hold. */
  offPath(threadId: string, leaf: string | null, ids: string[]): Promise<string[]> {
    return this.request({ method: "offPath", args: [threadId, leaf, ids] });
  }

  /** The branch `own` ends once `main` hid it. */
  split(scope: SyncScope, main: string, own: string): Promise<SyncSplit | undefined> {
    return this.request({ method: "split", args: [scope, main, own] });
  }

  /** Which of the ends taken off the screen still hide a line written on this PC. */
  unseen(scope: SyncScope, leaf: string | null, ends: SyncHiddenEnd[], checked?: string | null): Promise<SyncUnseen> {
    return this.request({ method: "unseen", args: [scope, leaf, ends, checked] });
  }

  /** Time-ordered merge for concurrent multi-PC bot/routine branches under `main` and `others`. */
  merge(scope: SyncScope, main: string, others: string[], own: string | null): Promise<SyncMerge | undefined> {
    return this.request({ method: "merge", args: [scope, main, others, own] });
  }

  alongside(scope: SyncScope, page: SyncMovePage): Promise<SyncPlacement> {
    return this.request({ method: "alongside", args: [scope, page] });
  }

  conflicts(scope: SyncScope, after: number, through: number, leaf: string | null): Promise<SyncResolutions> {
    return this.request({ method: "conflicts", args: [scope, after, through, leaf] });
  }

  /** The lines plain appends left off the path to `leaf`, and the join that brings them back. */
  leftLines(scope: SyncScope, leaf: string | null): Promise<SyncLeftLines> {
    return this.request({ method: "leftLines", args: [scope, leaf] });
  }

  legacyThreads(botSyncId: string): Promise<string[]> {
    return this.request({ method: "legacyThreads", args: [botSyncId] });
  }

  migrate(scope: SyncScope, crash?: MigrationCrash, deferUnreadable = false, botIds?: Record<string, string>): Promise<MigrationProgress> {
    return this.request({ method: "migrate", args: [scope, crash, deferUnreadable, botIds] });
  }

  get failed(): boolean {
    return this.failure !== null;
  }

  async close(): Promise<void> {
    if (!this.failure) await this.request({ method: "close", args: [] });
    await this.exited;
  }
}
