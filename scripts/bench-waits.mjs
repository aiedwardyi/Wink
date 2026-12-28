import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { StatementSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import workers, { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";

const counters = getEnvironmentData("waits") ?? new Int32Array(new SharedArrayBuffer(16));
const offset = isMainThread ? 0 : 2;
const load = name => import(pathToFileURL(resolve("server", name + ".ts")).href);
const data = process.env.OMB_DATA_DIR;
const epoch = 1_790_000_000_000;

function countReads() {
  for (const method of ["get", "all", "iterate"]) {
    const read = StatementSync.prototype[method];
    StatementSync.prototype[method] = function (...args) {
      const result = read.apply(this, args);
      Atomics.add(counters, offset, 1);
      if (method === "iterate") return (function* () {
        for (const row of result) {
          Atomics.add(counters, offset + 1, 1);
          yield row;
        }
      })();
      Atomics.add(counters, offset + 1, method === "all" ? result.length : Number(!!result));
      return result;
    };
  }
}

async function seed(shape) {
  const { messageDatabase, closeMessageDb } = await load("message-db");
  const db = messageDatabase();
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const head = db.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)");
  const bots = [], groups = [];
  const { counts, rooms, legacy, notes, words, prompts, fork } = shape;
  const modelSelection = { instanceId: "fixture", model: "fixture" };
  for (const [i, count] of [...counts, ...rooms].entries()) {
    const group = i >= counts.length;
    const threadId = "t" + i;
    const id = (group ? "g" : "b") + i;
    const createdAt = epoch + i;
    const task = { threadId, title: "Question " + i, createdAt, resumeCursors: {} };
    const base = { id, threadId, name: "Chat " + i, unread: i % 3 !== 1, readAt: createdAt + count - i % 217, createdAt,
      ...(!legacy.includes(i) && { tasks: [task] }) };
    if (group) groups.push({ ...base, memberIds: ["b1", "b2"], defaultResponder: { kind: "everyone" }, bulletin: "" });
    else bots.push({ ...base, title: "", description: "", notifications: false, color: "purple", modelSelection, resumeCursors: {}, computer: "off" });
    let parentId = null;
    db.exec("BEGIN");
    for (let n = 0; n < count; n++) {
      const key = "m" + i + "-" + n;
      const role = n % prompts ? "bot" : "user";
      const kind = role === "user" ? "text" : n % notes === 1 ? "note" : n % 997 === 3 ? "options" : "text";
      const text = kind === "note" ? "[pane 1234abcd] DONE check " + n : key + " useful detail".repeat(words + n % 5);
      const row = { id: key, at: createdAt + n, role, kind, text, parentId,
        ...(kind === "options" && { card: { title: key, options: ["a", "b"], askUser: true, answered: "a" } }),
        ...(kind === "note" && { origin: n % 2 ? "east" : "west" }) };
      if (fork && n > 5 && n % fork === 0) row.parentId = "m" + i + "-" + (n - 4);
      insert.run(threadId, key, row.at, role, kind, text, JSON.stringify(row));
      parentId = key;
    }
    if (count) head.run(threadId, parentId);
    db.exec("COMMIT");
  }
  closeMessageDb();
  const packets = ["east", "west"].map((origin, k) => {
    const i = k + 3;
    const value = { id: "new-" + origin, at: epoch + 2_000_000 + i, kind: "text", role: "bot", origin,
      text: origin, parentId: "m" + i + "-" + (counts[i] - 1) };
    return [{ cursor: 1, kind: "row", rowId: value.id, value, conflict: false },
      { cursor: 2, kind: "head", rowId: "", value: value.id, conflict: false }];
  });
  const config = { instances: { fixture: { driver: "not-a-real-driver", displayName: "Fixture" } } };
  for (const [name, value] of Object.entries({ bots, groups, config, packets })) writeFileSync(join(data, name + ".json"), JSON.stringify(value));
}

async function bundle(outdir) {
  const { build } = await import("esbuild");
  const { serverBundleOptions } = await import("./server-bundle-options.mjs");
  const entries = ["index", "cold-thread-worker", "boot-reads-worker", "history-worker", "backup-worker", "thread-sync-v2-worker"];
  await build({
    ...serverBundleOptions, entryPoints: entries.map(name => resolve("server", name + ".ts")), outdir,
    plugins: [...serverBundleOptions.plugins, {
      name: "fixture",
      setup(builder) {
        builder.onLoad({ filter: /[\\/]server[\\/]index\.ts$/ }, ({ path }) => ({
          contents: readFileSync(path, "utf8") + "\nexport { store, startupTiming };", loader: "ts",
        }));
      },
    }],
  });
  writeFileSync(join(outdir, "package.json"), '{"type":"module"}');
}

async function play(bundleDir) {
  process.env.ORBIT_REMOTE_AUTO = "0";
  const { freePortBlock } = await load("testing/ports");
  const port = await freePortBlock([0, 1]);
  process.env.OMB_PORT = String(port);
  process.env.OMB_WEBHOOK_PORT = "0";
  const packets = JSON.parse(readFileSync(join(data, "packets.json"), "utf8"));
  setEnvironmentData("waits", counters);
  workers.Worker = class extends workers.Worker {
    constructor(entry, opts = {}) {
      super(entry, { ...opts, execArgv: [...(opts.execArgv ?? []), "--import", import.meta.url] });
    }
  };
  syncBuiltinESMExports();
  countReads();
  let store, cursor, list, hold, last;
  const steps = [];
  const tick = () => {
    const now = performance.now();
    hold = Math.max(hold, now - last);
    last = now;
  };
  const sample = setInterval(tick, 1);
  async function step(name, work) {
    const before = Array.from(counters);
    hold = 0;
    const start = last = performance.now();
    await work();
    tick();
    const [reads, rows, workerReads, workerRows] = Array.from(counters, (n, i) => n - before[i]);
    steps.push({ name, seconds: (last - start) / 1000, reads, rows, workerReads, workerRows, holdMs: hold });
  }
  async function request(path, headers = {}) {
    const response = await fetch("http://127.0.0.1:" + port + "/api/" + path, {
      headers: { ...headers, authorization: "Bearer " + process.env.OMB_COMMS_TOKEN },
    });
    assert.equal(response.status, 200, path);
    return response;
  }
  async function snapshot(open) {
    const res = await request("bots?messages=200", { "x-open-chat": open, "x-worker-status": "later" });
    list = await res.json();
    assert.equal(list.bots.length, store.bots.length);
    assert.equal(list.groups.length, store.groups.length);
    cursor = list.cursor;
  }
  async function status() {
    if ([...list.bots, ...list.groups].some(chat => chat.workerStatusLater)) await (await request("bots/worker-status")).json();
  }
  async function connect(since) {
    const res = await request("events?screens=off" + (since ? "&since=" + encodeURIComponent(since) : ""), { accept: "text/event-stream" });
    let buffer = "", hello;
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const frames = buffer.split("\n\n");
      buffer = frames.pop();
      for (const frame of frames) {
        const line = frame.split("\n").find(line => line.startsWith("data: "));
        if (!line) continue;
        const value = JSON.parse(line.slice(6));
        if (value.kind === "hello") {
          hello = value;
          if (!hello.resumed || hello.cursor === since) return hello;
        } else if (hello && value.seq === Number(hello.cursor.split(":").at(-1))) return hello;
      }
    }
    throw new Error("incomplete stream");
  }
  function write(seconds) {
    const count = Math.ceil(seconds / 6);
    for (const id of [1, 2]) store.appendTogether("t" + id, Array.from({ length: count }, (_, n) => ({
      id: ["reply", seconds, id, n].join("-"), at: epoch + 3_000_000 + seconds * 1000 + n, kind: "text", role: "bot", text: "Answer " + n,
    })), () => {});
  }
  await step("start", async () => {
    const app = await import(pathToFileURL(join(bundleDir, "index.js")).href);
    store = app.store;
    await setImmediate();
    await Promise.all([snapshot("b0"), connect()]);
    app.startupTiming.paint();
    await status();
  });
  await step("open", async () => {
    await Promise.all([snapshot("b1"), connect()]);
    await status();
  });
  for (const seconds of [10, 180, 3600]) {
    write(seconds);
    await step(String(seconds), async () => {
      const hello = await connect(cursor);
      if (hello.resumed) cursor = hello.cursor;
      else {
        await snapshot("b1");
        await status();
      }
    });
  }
  await step("long", async () => {
    const page = request("threads/t0/messages?limit=200").then(res => res.json());
    await setImmediate();
    write(1);
    packets.forEach((packet, i) => store.applySyncChanges("b" + (3 + i), "t" + (3 + i), packet));
    assert.equal((await page).messages.at(-1).id, store.activeLeaf("t0"));
    assert.equal(store.activeLeaf("t3"), "new-east");
    assert.equal(store.activeLeaf("t4"), "new-west");
  });
  clearInterval(sample);
  const weights = [2.1752, 8.2659, 47.8554, 16.0968, 6.5257, 0];
  console.log("WAIT " + JSON.stringify({
    steps, sum: steps.reduce((n, step) => n + step.seconds, 0), worst: Math.max(...steps.map(s => s.seconds)),
    daily: steps.reduce((n, step, i) => n + step.seconds * weights[i], 0), peakMiB: process.resourceUsage().maxRSS / 1024,
  }));
  process.emit("SIGTERM");
}

if (!isMainThread) countReads();
else {
  assert.ok(data && process.env.HOME && resolve(data) === join(resolve(process.env.HOME), "fixture-data"));
  const [mode, input] = process.argv.slice(2);
  if (mode === "bundle") await bundle(input);
  else if (mode === "seed") {
    mkdirSync(data);
    await seed(input ? JSON.parse(readFileSync(input, "utf8")) : {
      counts: [600_000, ...Array.from({ length: 100 }, (_, i) => 120 + i * 7)],
      rooms: [], legacy: [0, 11, 18], notes: 137, words: 14, prompts: 11, fork: 0,
    });
  } else {
    assert.equal(mode, "play");
    await play(input);
  }
}
