// Preloaded with --import into a harness boot: each Claude sendTurn unloads its chat and starts the chat's background
// load, so the turn runs while Map would still be loading the chat; a COLD_TURN_GATES/unload file holding a thread id
// does the same at once. The load's page reads wait for a COLD_TURN_GATES/<threadId> file. COLD_TURN_LOG gets a line
// for each whole read of a chat while its load waits, each started and settled turn, each load that lands and each request. A
// COLD_TURN_GATES/paint file paints the app, as its first open does, and the log gets a line once the after-paint warm has run.
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { Server, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { coldLoad } from "../cold-thread.ts";
import type { ProviderInstance } from "../contracts.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { storedHead } from "../message-db.ts";
import { startupTiming } from "../startup-timing.ts";
import { Store } from "../store.ts";
import { typedValueLines, typedValuesBlock } from "../typed-values.ts";

const log = process.env.COLD_TURN_LOG!;
const gates = process.env.COLD_TURN_GATES!;
const write = (entry: Record<string, unknown>) => appendFileSync(log, `${JSON.stringify(entry)}\n`);
const loading = new Set<string>();
const held: Array<{ threadId: string; read: () => void }> = [];
let store: Store | undefined;

const unload = (threadId: string, start = true) => {
  // SAFETY: threads is Store's chat cache; dropping an entry is what a trim does to an idle chat.
  (store as unknown as { threads: { delete(threadId: string): void } }).threads.delete(threadId);
  loading.add(threadId);
  if (start) void coldLoad(store!, threadId);
  write({ unloaded: threadId });
};

const summaries = new Set<string>();
const setSyncWriter = Store.prototype.setSyncWriter;
Store.prototype.setSyncWriter = function (writer) {
  setSyncWriter.call(this, writer);
  if (!writer) return;
  store = this;
  process.on("message", ({ summary: threadId }: { summary?: string }) => {
    if (!threadId) return;
    summaries.add(threadId);
    const source = this.appendMessage(threadId, { role: "user", kind: "text", text: "Send to jane@example.test." });
    const answer = this.appendMessage(threadId, { role: "bot", kind: "text", text: "Ready." });
    const block = typedValuesBlock(typedValueLines([source]), Infinity);
    const saved = this.appendCompaction(threadId, {
      v: 1, summary: `A flower shop.\n\n${block}`, coveredThroughId: answer.id, firstKeptId: null,
      contextWindow: 200_000, estimatedTokensBefore: 1_000, sourceMessageCount: 2,
    });
    if (threadId !== "loaded") unload(threadId, threadId === "loading");
    this.onChange(change => {
      if (change.type === "message" && change.threadId === threadId && change.message.sendId) {
        write({ sent: change.message.id, cached: this.activeLeaf(threadId), saved: storedHead(threadId) });
      }
    });
    write({ summary: threadId, id: saved.id, loaded: this.loaded(threadId), block });
  });
};

const post = Worker.prototype.postMessage;
Worker.prototype.postMessage = function (this: Worker, request: { threadId?: string; after?: number }, transfer?: Parameters<Worker["postMessage"]>[1]) {
  const threadId = request?.threadId;
  if (threadId !== undefined && loading.has(threadId) && request.after !== undefined && !existsSync(join(gates, threadId))) held.push({ threadId, read: () => post.call(this, request, transfer) });
  else post.call(this, request, transfer);
};
setInterval(() => {
  const ask = join(gates, "unload");
  if (existsSync(ask)) {
    const threadId = readFileSync(ask, "utf8");
    rmSync(ask);
    unload(threadId);
  }
  const paint = join(gates, "paint");
  if (existsSync(paint)) {
    rmSync(paint);
    startupTiming.paint();
    // the warm takes a turn of the loop before each chat
    void startupTiming.waitFor("warm chats").then(() => setImmediate(() => setImmediate(() => write({ painted: true }))));
  }
  for (const entry of held.filter((entry) => existsSync(join(gates, entry.threadId)))) {
    held.splice(held.indexOf(entry), 1);
    entry.read();
  }
}, 20).unref();

// SAFETY: thread() is Store's whole read of a chat into its cache; the hook only watches it.
const internals = Store.prototype as unknown as { thread(this: Store, threadId: string): unknown };
const thread = internals.thread;
internals.thread = function (this: Store, threadId: string) {
  store ??= this;
  if (loading.has(threadId) && !this.loaded(threadId)) write({ wholeRead: threadId, stack: new Error().stack?.split("\n").slice(2, 10).map((line) => line.trim()) });
  return thread.call(this, threadId);
};
const warm = Store.prototype.warm;
Store.prototype.warm = function (this: Store, threadId) {
  if (loading.has(threadId) && !this.loaded(threadId)) write({ wholeRead: threadId, stack: new Error().stack?.split("\n").slice(2, 10).map((line) => line.trim()) });
  warm.call(this, threadId);
};
const adopt = Store.prototype.adopt;
Store.prototype.adopt = function (this: Store, threadId, read) {
  const landing = loading.has(threadId) && !this.loaded(threadId);
  adopt.call(this, threadId, read);
  if (landing) write({ landed: threadId, rows: read.messages.length });
};

const emit = Server.prototype.emit;
Server.prototype.emit = function (this: Server, name: string, ...rest: unknown[]) {
  if (name === "request") write({ asked: (rest[0] as IncomingMessage).url });
  return emit.call(this, name, ...rest);
};

const create = ClaudeDriver.create.bind(ClaudeDriver);
ClaudeDriver.create = async (input) => {
  const instance: ProviderInstance = await create(input);
  instance.adapter.onEvent((event) => {
    // after the runtime subscribers and the work they put off to the loop's next turn
    if (event.type === "turn.completed") setImmediate(() => setImmediate(() => write({ settled: event.threadId })));
    else if (event.type === "turn.started") setImmediate(() => setImmediate(() => write({ started: event.threadId })));
  });
  const sendTurn = instance.adapter.sendTurn.bind(instance.adapter);
  instance.adapter.sendTurn = (turn) => {
    if (!summaries.has(turn.threadId)) unload(turn.threadId);
    return sendTurn(turn);
  };
  return instance;
};
