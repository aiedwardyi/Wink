// Drives the shipped chat app and the pinned engine with a scripted provider in a disposable home.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import { scratch } from "../runtime/release.mjs";
import { resetPathCacheForTests } from "../../../server/env-path.ts";

const lab = join(import.meta.dirname, "../runtime");
const binary = join(import.meta.dirname, "../../../dist-native/chat/t3-0.1.16-win32-x64/t3.exe");
const engines = [];
globalThis.winkTestEngines = engines;

function replaced(source, from, to) {
  assert.ok(source.includes(from), "Fixture anchor moved: " + from);
  return source.replace(from, () => to);
}

// The engine launches only the scripted provider and reaches nothing outside this process.
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith("/server/t3/host.mjs")) {
      let source = replaced(result.source.toString(), "NODE_OPTIONS: '--require=\"'",
        "NODE_OPTIONS: '--require=\"' + process.env.WINK_TEST_SHIM + '\" --require=\"'");
      source = replaced(source, "attach(child) {", "attach(child) { globalThis.winkTestEngines.push(child);");
      source = replaced(source, "const catalog = providers.refresh();",
        "const catalog = globalThis.winkTestCatalog ? globalThis.winkTestCatalog(() => providers.refresh()) : providers.refresh();");
      return { ...result, source };
    }
    if (url.endsWith("/lab/t3/runtime/folders.mjs")) {
      return { ...result, source: replaced(result.source.toString(), "return await addFolder(cwd);",
        "if (globalThis.winkTestFolderTaken) await addFolder(cwd);\n    return await addFolder(cwd);") };
    }
    if (url.endsWith("/lab/t3/runtime/host.mjs")) {
      let source = result.source.toString().replace('"--ttl", "1h", ', "");
      return { ...result, source: replaced(source, '"--json", ...args]',
        '...(process.env.WINK_TEST_TTL ? ["--ttl", process.env.WINK_TEST_TTL] : []), "--json", ...args]') };
    }
    return result;
  },
});
const { createApp, prepareHost } = await import("../../../server/t3/app.mjs");

const shim = (root, node) => `
const cp = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const block = kind => () => { throw Object.assign(new Error("Trial blocked " + kind), { code: "EACCES" }); };
net.Socket.prototype.connect = function () {
  process.nextTick(() => this.destroy(Object.assign(new Error("Trial blocked connect"), { code: "ECONNREFUSED" })));
  return this;
};
require("node:dgram").createSocket = block("datagram");
globalThis.fetch = async () => block("fetch")();
const spawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function (options) {
  if (path.basename(options.file).toLowerCase() !== "codex.exe") {
    const missing = ${JSON.stringify(join(root, "bin", "codex.exe", "missing.exe"))};
    return spawn.call(this, { ...options, file: missing, args: [missing], windowsHide: true });
  }
  const args = [${JSON.stringify(node)}, ${JSON.stringify(join(root, "codex.mjs"))},
    ...(options.args.includes("--version") ? ["--version"] : [])];
  const envPairs = [${JSON.stringify("SystemRoot=" + process.env.SystemRoot)},
    ...["HOME", "CODEX_HOME", "TEMP", "TMP"].map(key => key + "=" + process.env[key])];
  return spawn.call(this, { ...options, envPairs, file: args[0], args, windowsHide: true, windowsVerbatimArguments: false });
};
`;

async function provider(root) {
  let source = await readFile(join(lab, "codex.mjs"), "utf8");
  source = replaced(source, "function requestText(raw) {",
    'function requestText(raw) {\n  raw = raw?.replace(/^[^]*\\[end-wink:[^\\]]*\\]\\n/, "");');
  source = replaced(source, 'import { appendFileSync } from "node:fs";', 'import { appendFileSync, existsSync } from "node:fs";');
  // "wait NAME" holds the second half of its answer until the test writes NAME.
  source = replaced(source, '  if (text === "hold") return;', `  if (text === "hold") return;
  if (text.startsWith("wait ")) {
    delta("first half, ");
    const timer = setInterval(() => {
      if (!existsSync(join(HOME, text.slice(5)))) return;
      clearInterval(timer);
      delta("second half");
      finish();
    }, 20);
    return;
  }`);
  await writeFile(join(root, "codex.mjs"), replaced(source, "requestHash: hash(text),", "requestHash: hash(text), text, raw, cwd, instructions: params.developerInstructions,"));
}

const restored = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
  "GROK_HOME", "PATH", "WINK_TEST_SHIM", "WINK_TEST_TTL"];

/** "catalog" starts the engine early, as the packaged app does, and holds the account check until it settles. */
export async function openFixture(t, { ttl, catalog, folderTaken, context = () => "", services = {} } = {}) {
  const root = await mkdtemp(join(scratch, "reconnect-"));
  t.diagnostic(root);
  const saved = Object.fromEntries(restored.map(key => [key, process.env[key]]));
  const folders = { HOME: root, USERPROFILE: root, APPDATA: join(root, "app"), LOCALAPPDATA: join(root, "local"),
    TEMP: join(root, "tmp"), TMP: join(root, "tmp"), CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"), GROK_HOME: join(root, "grok") };
  for (const folder of [...Object.values(folders), join(root, "bin")]) await mkdir(folder, { recursive: true });
  await writeFile(join(root, "bin", "codex.exe"), "");
  await writeFile(join(root, "shim.cjs"), shim(root, process.execPath));
  await provider(root);
  Object.assign(process.env, folders, { PATH: join(root, "bin"), WINK_TEST_SHIM: join(root, "shim.cjs").replaceAll("\\", "/") });
  resetPathCacheForTests();
  if (ttl) process.env.WINK_TEST_TTL = ttl;

  // Records each chat's event socket so a test can cut it while the engine keeps running.
  const sockets = [];
  // "refuse" names a provider the engine does not have; "lose" drops the answer after the engine got the message.
  const wire = { mode: undefined, changed: 0 };
  function tamper(type, payload) {
    if (wire.mode === "refuse" && payload?.modelSelection && ["message.dispatch", "t3_thread_configure"].includes(type)) {
      payload.modelSelection.instanceId = "missing";
      wire.changed++;
      return true;
    }
    return ["cut", "lose"].includes(wire.mode) && ["message.dispatch", "t3_thread_send"].includes(type) && !!++wire.changed;
  }
  const Native = globalThis.WebSocket;
  globalThis.WebSocket = class extends Native {
    constructor(url, options) {
      super(url, options);
      if (!String(url).includes("wsTicket=")) return;
      sockets.push(this);
      this.addEventListener("message", ({ data }) => {
        if (Buffer.from(data).includes('"run.updated"') && JSON.parse(Buffer.from(data)).values?.some(
          frame => frame.event?.type === "run.updated" && frame.event.payload.status === "completed")) {
          wire.completed = true;
          changes.emit("change");
        }
        if (!Buffer.from(data).includes('"synchronized"')) return;
        this.synchronized = true;
        changes.emit("change");
      });
    }
    send(data) {
      const frame = wire.mode && typeof data === "string" && JSON.parse(data);
      if (!frame || !tamper(frame.payload?.type, frame.payload)) return super.send(data);
      if (wire.mode === "cut") return this.close();
      super.send(JSON.stringify(frame));
      if (wire.mode === "lose") this.close();
    }
  };
  const { fetch } = globalThis;
  globalThis.fetch = async (url, options) => {
    const body = wire.mode && typeof options?.body === "string" && options.body.startsWith("{") && JSON.parse(options.body);
    if (wire.mode === "missing" && body?.params?.name === "t3_thread_send") {
      const { threadId } = body.params.arguments;
      return Response.json({ id: body.id, result: { structuredContent: { threadId } } });
    }
    if (!body || !tamper(body.params?.name, body.params?.arguments)) return fetch(url, options);
    if (wire.mode === "cut") throw new TypeError("fetch failed");
    const answer = await fetch(url, { ...options, body: JSON.stringify(body) });
    if (wire.mode === "lose") throw new TypeError("fetch failed");
    return answer;
  };
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));

  const work = join(root, "data/work");
  await mkdir(work, { recursive: true });
  const bots = ["one", "two"].map(id => ({ id, name: "Atlas", threadId: "thread-" + id, cwd: work,
    modelSelection: { instanceId: "codex", model: "gpt-5.4" } }));
  const held = Promise.withResolvers();
  globalThis.winkTestCatalog = catalog && (refresh => {
    const checking = catalog.then(refresh);
    // The host attaches its own handler first. The next one is a chat that waits for this check.
    let handlers = 0;
    const then = (...handler) => {
      if (handlers++) held.resolve();
      return checking.then(...handler);
    };
    return { then, catch: onRejected => then(undefined, onRejected) };
  });
  globalThis.winkTestFolderTaken = folderTaken;
  const start = () => createApp({ root: join(root, "data"), prepared: catalog && prepareHost(join(root, "data")), async restoreAccounts() {}, pin() {}, started() {}, settled() {},
    claudeAccounts: () => ({ accounts: [], main: "claude", order: [] }), context,
    integrations: () => ({ agents: null, terminal: null }), ...services,
    lookup: (id, thread) => bots.find(bot => id === (thread ? bot.threadId : bot.id)) });

  let app = start();
  async function request(method, path, body, headers = {}) {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { headers: { "x-trial-page": "page", ...headers }, method });
    const res = { writeHead(status) { this.status = status; }, end(data) { this.body = data && JSON.parse(data); } };
    await app.handle(req, res, new URL("/api/t3/" + path, "http://localhost"), "desktop");
    return { status: res.status, body: res.body };
  }
  async function bot(id) {
    const { status, body } = await request("GET", "bots?botId=" + id);
    assert.equal(status, 200, JSON.stringify(body));
    return { ...body.bots[0], queued: body.queued["thread-" + id] ?? [] };
  }
  const changes = new EventEmitter().setMaxListeners(0);
  const streams = [];
  // Follows one chat the way its page does.
  async function follow(id) {
    const stream = Object.assign(new EventEmitter(), { destroyed: false, frames: [], writeHead() {}, end() { this.emit("close"); },
      write(data) { this.frames.push(data); changes.emit("change"); } });
    await app.handle({ method: "GET", headers: {} }, stream, new URL("http://localhost/api/t3/events?page=page&botId=" + id), "desktop");
    streams.push(stream);
    return () => stream.frames.flatMap(data => data.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))));
  }
  async function until(check, label, ms = 20000) {
    const signal = AbortSignal.timeout(ms);
    for (;;) {
      const value = await check();
      if (value) return value;
      try { await once(changes, "change", { signal }); } catch { assert.fail("Timed out: " + label + "\n" + warnings.join("\n")); }
    }
  }
  async function trace() {
    return (await readFile(join(root, "fixture.ndjson"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  }
  t.after(async () => {
    for (const stream of streams) stream.end();
    try { await app.close(); } catch (error) { t.diagnostic("close: " + error.message); }
    for (const child of engines.splice(0)) if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "close"); }
    globalThis.WebSocket = Native;
    globalThis.fetch = fetch;
    delete globalThis.winkTestCatalog;
    delete globalThis.winkTestFolderTaken;
    console.warn = warn;
    for (const key of restored) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    resetPathCacheForTests();
  });
  let sends = 0;
  return {
    get app() { return app; },
    async restart() { await app.close(); app = start(); },
    root, request, bot, bots, held: held.promise, follow, until, warnings, wire, sockets, engines, trace,
    starts: async () => (await trace()).filter(row => row.method === "turn/start").map(({ text, model }) => ({ text, model })),
    send: (id, text, options = {}) => request("POST", "bots/" + id + "/messages",
      { threadId: "thread-" + id, sendId: "send-" + ++sends, text, ...options }),
    pick: (id, model) => request("PATCH", "bots/" + id, { modelSelection: { instanceId: "codex", model } }),
    async stop(id) {
      const { trialMessage } = await bot(id);
      return request("POST", "bots/" + id + "/interrupt", { threadId: "thread-" + id }, { "x-trial-message": trialMessage });
    },
    reopened: () => until(() => sockets.at(-1).readyState === Native.OPEN && sockets.at(-1).synchronized, "reopened connection"),
    idle: id => until(async () => { const row = await bot(id); return !row.busy && row; }, id + " idle"),
    release: name => writeFile(join(root, name), ""),
    /** Ends every engine login, as T3's own command line does. */
    async revoke() {
      const cli = async (...args) => (await promisify(execFile)(binary, ["auth", "session", ...args], { windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, ...folders, PATH: process.env.PATH, T3CODE_HOME: join(root, "data/t3") } })).stdout;
      const open = sockets.filter(socket => socket.readyState === Native.OPEN).map(socket => once(socket, "close"));
      for (const { sessionId } of JSON.parse(await cli("list", "--json"))) await cli("revoke", sessionId);
      await Promise.all(open);
    },
    /** Cuts every open event socket, as a closed connection would, and waits until each one reports it. */
    async drop() {
      const open = sockets.filter(socket => socket.readyState === Native.OPEN);
      assert.ok(open.length, "no event socket");
      const closed = open.map(socket => new Promise(done => socket.addEventListener("close", done)));
      for (const socket of open) socket.close();
      await Promise.all(closed);
    },
  };
}
