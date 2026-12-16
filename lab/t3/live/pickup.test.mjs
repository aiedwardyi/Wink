import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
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
    "./shrink.cjs": { museShrinkArgs: () => [] },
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

for (const missing of [null, false]) for (const turn of [{ method: "turn/start" }, { type: "user" }]) {
  test("A33 missing context " + missing + " never sends an opaque reference to the provider, " + JSON.stringify(turn), async () => {
    const pipe = harness(() => missing);
    const error = await pipe.write({ ...turn, text: "[wink:" + randomUUID() + "]\nqueued" });
    assert.deepEqual(pipe.output, []);
    assert.ok(error);
  });
}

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
    const second = pickup.prepareTurn(bot, "do that", "source");
    assert.notEqual(second.text, queued.text);
    assert.equal(second.text.slice(44), queued.text.slice(44));
    assert.notEqual(pickup.prepareTurn(bot, "do that").text, queued.text);
    const resolved = pickup.resolve(id);
    assert.equal(pickup.resolve(second.text.slice(6, 42)), resolved);
    assert.match(resolved, /You are Changed/);
    assert.ok(resolved.includes("Project " + root + " memory today"));
    assert.match(resolved, /quoted excerpt ---\nthe plan/);
    const moved = pickup.prepareTurn(bot, "review it", undefined, false, " earlier peer line");
    const key = moved.text.slice(6, 42);
    assert.equal(pickup.resolve(key).split("memory today earlier peer line").length, 2);
    assert.match(pickup.resolve(key), /earlier peer line/);
    pickup.ended(bot.threadId, true);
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

test("a long message keeps the same personal instructions at pickup as a short one", () => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "pickup-"));
  const bot = { id: "bot", name: "Writer", threadId: "chat", cwd: root, title: "Editor",
    description: "Keep the examples. ".repeat(200) + "Use the agreed headings." };
  const pickup = createPickup(root, { lookup: () => bot, context: () => " Project notes." });
  try {
    const prefix = text => pickup.resolve(pickup.prepareTurn(bot, text).text.slice(6, 42));
    const short = prefix("Please review.");
    assert.ok(short.includes(bot.description));
    assert.equal(prefix("x".repeat(119_000)), short);
    assert.equal(prefix("x".repeat(120_000)), short);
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
    const first = pickup.resolve(id);
    pickup.close();
    pickup = createPickup(root, options, pending);
    assert.equal(pickup.resolve(id), first);
    assert.ok(first.endsWith("\n\nprivate input"));
    pickup.ended(bot.threadId, true);
    assert.equal(pending.size, 0);
    assert.equal(pickup.resolve(id), undefined);
    assert.ok(!readFileSync(join(root, "chat-inputs.sqlite")).includes("private input"));
  } finally {
    pickup.close();
    rmSync(root, { recursive: true, force: true });
  }
});


function chat(t) {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "brief-"));
  const bot = { id: "bot", name: "Writer", threadId: "chat", cwd: root };
  const pending = new Map();
  let note = "first";
  const options = {
    lookup: thread => thread === bot.threadId && bot,
    owner: id => id === "owner:1" && { botId: bot.id, threadId: bot.threadId },
    context: () => "\n" + "stay\n".repeat(120) + note,
  };
  let pickup = createPickup(root, options, pending);
  t.after(() => { pickup.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    root, change(value) { note = value; },
    restart() { pickup.close(); pickup = createPickup(root, options, pending); },
    input(hidden = false, previous, task) { return pickup.prepareTurn(bot, "hi", undefined, hidden, previous, task).text.slice(6, 42); },
    read(id, conversation = "session") { return pickup.resolve(id, conversation); },
    end(ok = true) { pickup.ended(bot.threadId, ok); },
    wire() {
      const stdout = new PassThrough(), stdin = new PassThrough();
      pickup.attach({ stdin, stdout });
      const encode = data => Buffer.from(data).toString("base64url");
      return {
        ask(key, conversation) {
          const id = Array.isArray(key) ? "brief:" + encode(JSON.stringify(key)) : key + ":" + encode(conversation);
          stdout.write("wink:pickup:" + randomUUID() + ":" + id + "\n");
          return JSON.parse(stdin.read()?.toString() ?? "null")?.instructions;
        },
        tell(value) { stdout.write("wink:told:" + encode(JSON.stringify(value)) + "\n"); },
      };
    },
  };
}

test("the owner supplies a system brief once, even when the temporary id is replaced", t => {
  const f = chat(t);
  const { ask, tell } = f.wire();
  const system = ask(["temporary", "owner:1", true, false]);
  assert.match(system, /You are Writer/);
  assert.ok(system.endsWith("first"));
  tell({ conversation: "session", was: "temporary" });
  assert.equal(ask(f.input(), "session"), "");
  f.end();
  f.change("later");
  const change = ask(f.input(), "session");
  assert.match(change, /\[Added:\]\nlater/);
  assert.doesNotMatch(change, /You are Writer|stay/);
  f.end();
  tell({ conversation: "session" });
  assert.equal(ask(f.input(), "session"), change);
  f.end();
  assert.equal(ask(["elsewhere", "other", true, false]), null);
});

test("private standing text is sent once and restored after compaction or a fresh chat", t => {
  const f = chat(t);
  const first = f.read(f.input());
  assert.match(first, /You are Writer/);
  f.end(false);
  assert.equal(f.read(f.input()), first);
  f.end();
  f.restart();
  assert.equal(f.read(f.input()), "");
  f.end();
  assert.ok(!readFileSync(join(f.root, "chat-inputs.sqlite")).includes("You are Writer"));
  f.wire().tell({ conversation: "session" });
  assert.equal(f.read(f.input()), first);
  f.end();
  assert.equal(f.read(f.input(), "fresh"), first);
});

for (const hidden of [true, false]) {
  test("a retry after a first write keeps its exact " + (hidden ? "hidden" : "visible") + " input", t => {
    const f = chat(t);
    const calls = [];
    const key = f.input(hidden, " handoff", fresh => { calls.push(fresh); return " task and notes " + calls.length; });
    const first = f.read(key);
    assert.match(first, /handoff task and notes 1/);
    f.change("different");
    assert.equal(f.read(key), first);
    f.restart();
    assert.equal(f.read(key), first);
    f.end(false);
    f.restart();
    assert.equal(f.read(key), first);
    assert.deepEqual(calls, [true]);
    f.end();
    assert.match(f.read(f.input()), /different/);
  });
}
