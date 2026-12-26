// Preloaded with --import into a harness boot: no engine runs. COLD_PROMPT_LOG gets a line for each provider turn: its input,
// how many of that chat's rows the server took from the database before it, whether it asked for the rows kept for a start, and
// whether the whole chat was in memory. The hook answers the turn itself. Every chat counts as a long one, which no start warms.
// While COLD_PROMPT_HOLD names a file that is not there, a whole load's pages wait for it. COLD_PROMPT_DIE kills the server at the
// first turn's "start", tool "step" or "answer".
import { appendFileSync, existsSync } from "node:fs";
import { StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import type { RuntimeEvent } from "../contracts.ts";
import { EventBus } from "../harness/bus.ts";
import { Store } from "../store.ts";

const log = process.env.COLD_PROMPT_LOG!;
const hold = process.env.COLD_PROMPT_HOLD;
const write = (entry: Record<string, unknown>) =>
  appendFileSync(log, `${JSON.stringify(entry, (_key, value) => (typeof value === "function" || value instanceof AbortSignal ? undefined : value))}\n`);
const waits = () => Boolean(hold && !existsSync(hold));
const reach = (moment: string) => { if (process.env.COLD_PROMPT_DIE === moment) process.kill(process.pid, "SIGKILL"); };
const rows = new Map<string, number>();
const parts = new Set<string>();
const took = (threadId: string, count: number) => rows.set(threadId, (rows.get(threadId) ?? 0) + count);

const lists = (value: unknown): unknown[][] => Array.isArray(value) ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(lists) : [];

const held: Array<() => void> = [];
const asked = new WeakMap<Worker, Map<number, string>>();
const post = Worker.prototype.postMessage;
Worker.prototype.postMessage = function (this: Worker, request: { id?: number; threadId?: string; after?: number; cap?: number; promptRows?: number }, transfer?: Parameters<Worker["postMessage"]>[1]) {
  if (request?.id !== undefined && request.threadId !== undefined) {
    let threads = asked.get(this);
    if (!threads) {
      const ids = threads = new Map();
      asked.set(this, ids);
      this.on("message", ({ id, value }: { id: number; value?: unknown }) => {
        const threadId = ids.get(id);
        if (threadId !== undefined) took(threadId, lists(value).reduce((sum, list) => sum + list.length, 0));
      });
    }
    threads.set(request.id, request.threadId);
    if (request.promptRows !== undefined) parts.add(request.threadId);
  }
  if (request?.cap !== undefined) request = { ...request, cap: 0 };
  if (request?.after !== undefined && waits()) held.push(() => post.call(this, request, transfer));
  else post.call(this, request, transfer);
};
setInterval(() => { if (!waits()) for (const read of held.splice(0)) read(); }, 20).unref();

let store: Store | undefined;
const { loaded } = Store.prototype;
Store.prototype.loaded = function (threadId) {
  store ??= this;
  return loaded.call(this, threadId);
};

// SAFETY: the three share one argument list; their overloads only split off the named parameters.
const statement = StatementSync.prototype as unknown as Record<"all" | "get" | "iterate", (...args: any[]) => any>;
const { all, get, iterate } = statement;
statement.all = function (...args) {
  const read = all.apply(this, args);
  took(args[0], read.length);
  return read;
};
statement.get = function (...args) {
  const row = get.apply(this, args);
  if (row) took(args[0], 1);
  return row;
};
statement.iterate = function (...args) {
  return iterate.apply(this, args).map((row: unknown) => (took(args[0], 1), row));
};

const attach = EventBus.prototype.attach;
const seen = new WeakSet();
EventBus.prototype.attach = function (instances) {
  for (const { adapter, driverKind, instanceId } of instances) {
    if (seen.has(adapter)) continue;
    seen.add(adapter);
    let turns = 0;
    adapter.sendTurn = async (input) => {
      const { threadId } = input;
      write({ turn: threadId, rows: rows.get(threadId) ?? 0, part: parts.has(threadId), loaded: store?.loaded(threadId) ?? false, instance: instanceId, input: { ...input, trace: undefined } });
      const turnId = `${instanceId}-${threadId}-${++turns}`;
      const base = () => ({ eventId: `${turnId}-${Math.random()}`, provider: driverKind, providerInstanceId: instanceId, threadId, turnId, createdAt: new Date().toISOString() });
      const say = (event: Record<string, unknown>) => this.publish({ ...base(), ...event } as RuntimeEvent);
      setImmediate(() => {
        input.onPromptSent?.();
        say({ type: "turn.started" });
        reach("start");
        say({ type: "item.started", itemType: "tool", itemId: `${turnId}-step`, title: "ls" });
        reach("step");
        say({ type: "item.completed", itemType: "tool", itemId: `${turnId}-step`, ok: true });
        say({ type: "item.completed", itemType: "assistant_text", itemId: `${turnId}-text`, text: "plain reply" });
        say({ type: "turn.completed", ok: true, promptAccepted: true });
        setImmediate(() => setImmediate(() => { write({ settled: threadId }); reach("answer"); }));
      });
      return { turnId };
    };
  }
  attach.call(this, instances);
};
