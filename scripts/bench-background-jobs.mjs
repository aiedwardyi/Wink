// Node 24, Windows. Pass another checkout as argv[2] to interleave the same
// foreground dispatch and model-selection probes. No engine or account access.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { createTerminalBridge } from "../electron/terminal-bridge.mjs";
import { createWorkerHostClient } from "../electron/worker-host-client.mjs";
import { jobShell, jobEnvironment } from "../electron/background-runner.mjs";

const samples = Number(process.argv[3] ?? 1000);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wink-bench-"));
const current = path.resolve(import.meta.dirname, "..");
const baseline = path.resolve(process.argv[2] ?? current);
for (const k of Object.keys(process.env)) if (!/^(PATH|SystemRoot|ProgramFiles|ComSpec|windir|PATHEXT|SystemDrive)$/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, OMB_DATA_DIR: path.join(root, ".orbit") });
const load = (base, name) => import(pathToFileURL(path.join(base, "server", name + ".ts")).href);
const times = new Map();
const sample = (key, n) => {
  if (!times.has(key)) times.set(key, []);
  times.get(key).push(n);
};
const ms = async run => { const start = performance.now(); await run(); return performance.now() - start; };
const print = () => {
  for (const [key, values] of times) {
    values.sort((a,b) => a-b);
    const q = n => values[Math.floor(n * values.length)].toFixed(4);
    console.log(key, "n", values.length, "p50", q(.5), "p95", q(.95));
  }
};
async function foreground(base) {
  const { callTool } = await load(base, "drivers/terminal-proxy");
  const { createBotRoutes } = await load(base, "bot-routes");
  const selection = model => ({ instanceId: "fake", model, mode: "pinned" });
  const bot = { id: "b", threadId: "t", modelSelection: selection("a") };
  const store = { bot: () => bot, patchBot: (_, patch) => Object.assign(bot, patch) };
  const registry = new Map([["fake", { instanceId: "fake", adapter: {} }]]);
  const api = createBotRoutes({ store, registry, wireBot: b => b, checkedModelSelection: selection => ({ ok: true, selection }) });
  let sends = 0;
  const stub = async (_, init) => {
    sends++;
    // Stop the clock at dispatch, excluding screen settling and polling.
    if (init.method === "POST") throw new Error("dispatched");
    return Response.json({ sessionId: "abcdefgh", screenText: "$" });
  };
  return {
    async dispatch() {
      const result = await callTool("terminal_send", stub, { host: "http://localhost", token: "test", botId: "b" }, { sessionId: "abcdefgh", generation: 1, text: "echo hello\n" });
      assert.equal(result.content[0].text, "dispatched");
    },
    async pick() {
      const model = bot.modelSelection.model === "a" ? "b" : "a";
      await api.patch(Readable.from([JSON.stringify({ modelSelection: selection(model) })]), { writeHead: status => assert.equal(status, 200), end() {} }, ["", "b"]);
      assert.equal(bot.modelSelection.model, model);
    },
    count: () => sends,
  };
}
const old = await foreground(baseline), now = await foreground(current);
const restore = [];
const counts = {};
for (const [lib, names] of [[fs, ["writeFileSync", "appendFileSync", "writeFile", "appendFile"]], [cp, ["spawn", "execFile", "spawnSync"]], [net, ["connect", "createConnection"]]]) {
  for (const name of names) {
    const original = lib[name];
    counts[name] = 0;
    lib[name] = function(...args) { counts[name]++; return original.apply(this, args); };
    restore.push(() => lib[name] = original);
  }
}
syncBuiltinESMExports();
for (const action of ["dispatch", "pick"]) {
  for (let i = -100; i < 1000; i++) {
    for (const entry of i % 2 ? [old, now] : [now, old]) {
      const elapsed = await ms(entry[action]);
      if (i >= 0) sample((entry === old ? "base " : "new ") + action, elapsed);
    }
  }
}
for (const undo of restore) undo();
syncBuiltinESMExports();
console.log("side effects", counts, "stub calls", old.count(), now.count());
assert.equal(old.count(), now.count());
assert.ok(Object.values(counts).every(n => n === 0));

const { createBackgroundJobs } = await load(current, "background-jobs");
const { createMailboxReceipts } = await load(current, "mailbox-receipts");
const { callTool } = await load(current, "drivers/terminal-proxy");
const require = createRequire(import.meta.url);
const host = createWorkerHostClient({ root: path.join(root, "host"), ptyModule: () => require.resolve("node-pty"), adopt: true });
const bridge = createTerminalBridge({ host: { readBot() {}, sendBot() {} }, workerHost: host });
const scope = { botId: "bot", threadId: "thread" };
let finished;
const jobs = createBackgroundJobs({
  bridge: bridge.credentials, origin: () => "device", receipts: createMailboxReceipts(Promise.resolve([])),
  store: { bot: () => ({}), taskByThread: () => ({}), appendMessage: () => ({ id: "n" }), row: () => undefined },
  wake() {}, artifact() {},
});
host.onJob(job => {
  if (job.exit !== null) void jobs.receive(job).then(() => host.job("jobAck", job)).then(() => finished());
});
const { readBody } = await load(current, "http-helpers");
const harness = createServer(async (req, res) => {
  const input = await readBody(req);
  const text = await jobs.tool(scope, input, req.headers["x-job-grant"]);
  res.end(JSON.stringify({ text }));
});
try {
  assert.ok(await host.prewarm(), "A Windows worker host is required");
  await bridge.start();
  harness.listen(0, "127.0.0.1");
  await once(harness, "listening");
  const config = { harness: "http://127.0.0.1:" + harness.address().port, commsToken: "fixture", jobGrant: "test" };
  const engine = "museAgent", command = "echo test";
  const [shell, args, windowsVerbatimArguments] = jobShell(engine, command);
  const env = jobEnvironment(process.env);
  for (let i = -5; i < samples; i++) {
    jobs.begin({ ...scope, engine, cwd: root, message: { id: String(i) }, grant: "test", permits: () => true });
    let direct, hosted;
    const native = async () => {
      let child;
      direct = await ms(() => {
        child = cp.spawn(shell, args, { env, cwd: root, windowsHide: true, windowsVerbatimArguments, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.resume();
        child.stderr.resume();
        return once(child, "spawn");
      });
      await once(child, "close");
    };
    const launch = async () => {
      const done = new Promise(resolve => { finished = resolve; });
      hosted = await ms(async () => {
        const result = await callTool("terminal_spawn", fetch, config, { label: "bench", command, background: true });
        assert.match(result.content[0].text, /Started background/);
      });
      await done;
    };
    for (const run of i % 2 ? [native, launch] : [launch, native]) await run();
    if (i >= 0) {
      sample("native launch", direct);
      sample("host launch", hosted);
      sample("paired overhead", hosted - direct);
    }
  }
} finally {
  print();
  host.close();
  harness.close();
  await bridge.close();
  await jobs.shutdown();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
}

const percentile = (key, q) => {
  const sorted = times.get(key);
  return sorted[Math.floor(sorted.length * q)];
};
for (const action of ["dispatch", "pick"]) {
  assert.ok(percentile("new " + action, .95) - percentile("base " + action, .95) < 1, action + " p95 regression");
}
assert.ok(percentile("paired overhead", .5) < 3, "warm launch median regression");
