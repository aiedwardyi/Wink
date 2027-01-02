import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";

import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import { ProviderReload } from "../harness/provider-reload.ts";
import { Store } from "../store.ts";
import { turnRegistry } from "../turn-registry.ts";
import { TurnWatchdog } from "../turn-watchdog.ts";
import { makeFakeDriver } from "./fake-driver.ts";
import { testHome } from "./test-home.ts";

const home = testHome();
const dir = join(home, "project");
mkdirSync(dir);
mkdirSync(join(home, ".orbit"), { recursive: true });
writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { codex: { driver: "codex" } } }));
const fake = makeFakeDriver({ kind: "codex" });
const model = "gpt-6.3-astra";
fake.driver.models.default = model;
fake.driver.models.options = [{ id: model, label: model, contextWindow: 200_000 }];
Array.prototype.splice.call(BUILT_IN_DRIVERS, 0, BUILT_IN_DRIVERS.length, fake.driver);
const socket = createServer();
await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
const address = socket.address();
assert.ok(address && typeof address === "object");
process.env.OMB_PORT = String(address.port);
await new Promise<void>((resolve) => socket.close(() => resolve()));

let store: Store;
let providers: ProviderReload;
let watchdog: TurnWatchdog;
const hold = Store.prototype.holdThreads;
Store.prototype.holdThreads = function (held) { store = this; hold.call(this, held); };
const started = ProviderReload.prototype.started;
ProviderReload.prototype.started = function (...args) { providers = this; return started.apply(this, args); };
const watch = TurnWatchdog.prototype.watch;
TurnWatchdog.prototype.watch = function (...args) { watchdog = this; return watch.apply(this, args); };
await import("../index.ts");
const { instance, emit } = fake.created.get("codex")!;
const bot = store!.createBot({ name: "Test", modelSelection: { instanceId: "codex", model }, computer: "off" });
const { threadId } = bot;
store!.patchBot(bot.id, { lastProjectCwd: dir });
const post = async (route: string, text?: string) => {
  const response = await fetch(`http://127.0.0.1:${address.port}/api/bots/${bot.id}/${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OMB_COMMS_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ threadId, text, sendId: randomUUID() }),
  });
  assert.equal(response.status, text ? 202 : 200);
  assert.ok(!(await response.json() as { queued?: boolean }).queued);
};

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const checking = barrier();
const folder = barrier();
const lateCompletion = process.argv[3] === "completion";
const stat = fs.stat;
if (!lateCompletion) fs.stat = new Proxy(stat, {
  async apply(target, receiver, args) {
    const result = await Reflect.apply(target, receiver, args);
    if (args[0] === dir && fs.stat !== stat) {
      fs.stat = stat;
      syncBuiltinESMExports();
      checking.resolve();
      await folder.promise;
    }
    return result;
  },
});
syncBuiltinESMExports();
const pending = process.argv[2] === "pending";
const entered = barrier();
const launch = barrier();
const first = barrier();
const second = barrier();
const settle = Store.prototype.settleTaskPacket;
let settled = 0;
Store.prototype.settleTaskPacket = function (...args) {
  settle.apply(this, args);
  if (args[0] === threadId) (++settled === 1 ? first : second).resolve();
};
const turnId = randomUUID();
const previous = randomUUID();
const calls: string[] = [];
let active = false;
instance.adapter.hasSession = (thread) => thread === threadId && active;
instance.adapter.interruptTurn = async () => { active = false; };
instance.adapter.sendTurn = async (input) => {
  active = true;
  calls.push(input.text);
  if (lateCompletion && calls.length === 1) {
    emit({ provider: "codex", eventId: randomUUID(), createdAt: new Date().toISOString(), threadId, turnId: previous, type: "turn.started" });
    return { turnId: previous };
  }
  entered.resolve();
  if (pending) await launch.promise;
  emit({ provider: "codex", eventId: randomUUID(), createdAt: new Date().toISOString(), threadId, turnId, type: "turn.started" });
  return { turnId };
};

await post("messages", "first request");
await (lateCompletion ? first : checking).promise;
assert.equal(bot.busy, true);
assert.equal(calls.length, lateCompletion ? 1 : 0);
await post("interrupt");
await post("messages", "second request");
await entered.promise;
if (!pending) await (lateCompletion ? second : first).promise;
const live = () => ({
  busy: bot.busy, session: instance.adapter.hasSession(threadId),
  provider: providers.current(threadId) === instance, watching: watchdog.watching(threadId),
  registered: turnRegistry.current(threadId)?.turnId === turnId,
});
const expected = { busy: true, session: true, provider: true, watching: true, registered: !pending };
assert.deepEqual(live(), expected);
if (lateCompletion) {
  emit({ provider: "codex", eventId: randomUUID(), createdAt: new Date().toISOString(), threadId, turnId: previous, type: "turn.completed", ok: false, stopReason: "cancelled" });
} else {
  folder.resolve();
  await (pending ? first : second).promise;
}
const returned = live();
launch.resolve();
await second.promise;
assert.equal(calls.length, lateCompletion ? 2 : 1);
assert.match(calls.at(-1)!, /second request/);
assert.deepEqual({ returned, after: live() }, { returned: expected, after: { ...expected, registered: true } });
active = false;
emit({ provider: "codex", eventId: randomUUID(), createdAt: new Date().toISOString(), threadId, turnId, type: "turn.completed", ok: true });
assert.deepEqual(live(), { busy: false, session: false, provider: false, watching: false, registered: false });
process.exit(0);
