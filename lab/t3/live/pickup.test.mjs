import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { scratch } from "../runtime/release.mjs";
import { createPickup } from "../../../server/t3/pickup.mjs";
import { chatFolder, history } from "../../../server/t3/history.ts";

// A synthetic provider pipe, including the existing host registration protocol.
// The clock advances without changing the process clock or opening a real CLI.
function harness(resolve) {
  const lines = new EventEmitter();
  const tasks = [];
  const output = [];
  let now = 0;
  class ChildProcess {
    spawn() {
      this.stdin = new Writable({ write(data, encoding, done) { output.push(data.toString()); done(); } });
      this.stdin.on("error", () => {});
      this.stdout = { push() {} };
      return 0;
    }
  }
  const modules = {
    "node:crypto": { randomUUID },
    "node:child_process": { ChildProcess },
    "node:readline": { createInterface: () => lines },
    "node:worker_threads": { isMainThread: true, BroadcastChannel: class { unref() {} postMessage() {} } },
  };
  const host = line => lines.emit("line", JSON.stringify(line));
  const stdout = { write(value) {
    const match = /^wink:pickup:([\w-]+):([\w-]+)$/.exec(value.trim());
    if (match) queueMicrotask(() => host({ request: match[1], id: match[2], instructions: resolve(match[2]) }));
    return true;
  } };
  runInNewContext(readFileSync(new URL("../../../server/t3/provider.cjs", import.meta.url), "utf8"), {
    Buffer, process: { env: {}, stdin: {}, stdout }, require: name => modules[name],
    setTimeout(fn, ms) { tasks.push({ fn, at: now + ms }); return { unref() {} }; },
  });
  const child = new ChildProcess();
  child.spawn();
  return {
    host, output, child,
    advance(ms) { now += ms; for (const task of tasks.splice(0)) if (task.at <= now) task.fn(); },
    write(data) { return new Promise(done => child.stdin.write(JSON.stringify(data) + "\n", error => done(error))); },
  };
}

for (const method of ["turn/start", "turn/steer", "session/prompt", "user"]) {
  test("A33 " + method + " gets fresh context after 61 minutes at pickup, in pipe order", async () => {
    const id = randomUUID();
    let memory = "first";
    const pipe = harness(key => key === id ? "persona " + memory + " project" : null);
    pipe.host({ id, instructions: "persona first project" });
    pipe.advance(61 * 60000);
    memory = "updated";
    const input = { ...(method === "user" ? { type: method } : { method }), text: "[wink:" + id + "]\nqueued" };
    await Promise.all([pipe.write(input), pipe.write({ method: "next" })]);
    assert.equal(pipe.output.length, 2);
    const first = JSON.parse(pipe.output[0]).text;
    assert.equal(first.split("persona updated project").length, 2);
    assert.doesNotMatch(first, /\[wink:|first/);
    assert.ok(first.endsWith("\nqueued"));
    assert.equal(JSON.parse(pipe.output[1]).method, "next");
  });
}
test("A33 a corked burst keeps each turn's own instructions and its order", async () => {
  const ids = [randomUUID(), randomUUID()];
  const pipe = harness(id => "bot " + ids.indexOf(id));
  pipe.child.stdin.cork();
  const writes = ids.map(id => pipe.write({ method: "turn/start", text: "[wink:" + id + "]\nhello" }));
  pipe.child.stdin.uncork();
  await Promise.all(writes);
  assert.equal(pipe.output.length, 2);
  for (const [index, line] of pipe.output.entries()) {
    assert.ok(JSON.parse(line).text.includes("bot " + index + "[end-wink:" + ids[index] + "]"));
  }
});

test("A33 missing context never sends an opaque reference to the provider", async () => {
  const pipe = harness(() => null);
  const error = await pipe.write({ method: "turn/start", text: "[wink:" + randomUUID() + "]\nqueued" });
  assert.deepEqual(pipe.output, []);
  assert.ok(error);
});

test("A33 a durable binding rechecks persona, memory, project and quote after restart", () => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "pickup-"));
  const bot = { id: "bot", name: "Initial", threadId: "chat", cwd: root };
  const folder = chatFolder(root, bot.threadId);
  mkdirSync(folder, { recursive: true });
  const store = history(folder);
  store.record({ kind: "message", message: { id: "source", role: "bot", kind: "text", text: "the plan", at: 1 } });
  store.close();
  let memory = "yesterday";
  const options = {
    lookup: (id, byThread) => byThread && id === bot.threadId ? bot : undefined,
    context: current => " Project " + current.cwd + " memory " + memory,
  };
  let pickup = createPickup(root, options);
  try {
    const queued = pickup.prepareTurn(bot, "do that", "source");
    const id = queued.text.slice(6, 42);
    assert.match(queued.text, /^\[wink:[\w-]+\]\ndo that$/);
    pickup.close();
    memory = "today";
    bot.name = "Changed";
    pickup = createPickup(root, options);
    assert.deepEqual(pickup.prepareTurn(bot, "do that", "source"), queued);
    assert.notEqual(pickup.prepareTurn(bot, "do that").text, queued.text);
    const resolved = pickup.resolve(id);
    assert.match(resolved, /You are Changed/);
    assert.ok(resolved.includes("Project " + root + " memory today"));
    assert.match(resolved, /quoted excerpt ---\nthe plan/);
    const moved = pickup.prepareTurn(bot, "review it", undefined, false, " earlier peer line");
    const key = moved.text.slice(6, 42);
    assert.equal(pickup.resolve(key).split("memory today earlier peer line").length, 2);
    assert.doesNotMatch(pickup.resolve(key), /earlier peer line/);
    assert.ok(!readFileSync(join(root, "chat-inputs.sqlite")).includes("memory today"));
    bot.cwd = join(root, "other");
    assert.equal(pickup.resolve(id), undefined);
    bot.cwd = root;
    bot.id = "other";
    assert.equal(pickup.resolve(id), undefined);
  } finally {
    pickup.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("A33 a private service turn stays off disk across an engine restart", () => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "pickup-"));
  const bot = { id: "bot", name: "Initial", threadId: "chat", cwd: root };
  const options = { lookup: () => bot, context: () => " project" };
  const pending = new Map();
  let pickup = createPickup(root, options, pending);
  try {
    const queued = pickup.prepareTurn(bot, "private input", undefined, true);
    assert.doesNotMatch(queued.text, /private input/);
    const id = queued.text.slice(6, 42);
    pickup.close();
    pickup = createPickup(root, options, pending);
    assert.ok(pickup.resolve(id).endsWith("\n\nprivate input"));
    assert.equal(pending.size, 0);
    assert.equal(pickup.resolve(id), undefined);
    assert.ok(!readFileSync(join(root, "chat-inputs.sqlite")).includes("private input"));
  } finally {
    pickup.close();
    rmSync(root, { recursive: true, force: true });
  }
});
