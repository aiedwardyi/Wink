import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import os from "node:os";
import test from "node:test";

import { createTerminalHost } from "./terminal-host.mjs";

// The start mark each shell really sends: only PowerShell adds the hash of its line (terminal-host.mjs 607, 632, 649).
const SHELLS = {
  win32: { env: {}, start: (id, line) => `\x1b]133;C;${id};${createHash("sha256").update(line.trim()).digest("base64")}\x07` },
  darwin: { env: { SHELL: "/bin/zsh" }, start: (id) => `\x1b]133;C;${id};\x07` },
  linux: { env: { SHELL: "/bin/bash" }, start: (id) => `\x1b]133;C;${id};\x07` },
};

function desk(t, platform, options = {}) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = { at: Date.UTC(2026, 11, 29), notes: [], shared: [], children: [], away: false };
  const owner = { id: 1, mainFrame: {}, isDestroyed: () => false, send() {} };
  f.host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => os.tmpdir(), platform, env: SHELLS[platform].env,
    freeMemory: () => 1024 ** 4, setPriority() {}, stallCheckMs: 5, now: () => f.at,
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fixture" }),
    notePane: async (_mail, scope, text) => { if (f.away) throw new Error("away"); f.notes.push({ pane: scope.pane, text }); },
    loadPty: () => ({ spawn: (_shell, _args, given) => {
      const child = { pid: 101 + f.children.length, options: given, writes: [], onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; }, write(text) { this.writes.push(text); }, resize() {}, kill() {} };
      f.children.push(child);
      return child;
    } }),
    ...options,
  });
  t.after(() => f.host.dispose());
  f.pass = async (ms) => {
    f.at += ms;
    t.mock.timers.tick(5);
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  f.open = async (command) => {
    const pane = await f.host.openForBot("bot-1", { label: "W1", command });
    const child = f.children.at(-1);
    child.data(`\x1b]133;D;${pane.sessionId};0\x07${SHELLS[platform].start(pane.sessionId, command)}${command}\r\n`);
    await f.pass(1_000);
    return { ...pane, child, prompt: (n = 1) => child.data(`\x1b]133;D;${pane.sessionId};${n}\x07`) };
  };
  return f;
}

test("a state the server missed while it was away reaches it once it is back", async (t) => {
  const f = desk(t, "win32", { workerLaunch: async (input) => {
    if (f.away) throw new Error("away");
    f.shared.push(input);
    return { kind: "pane" };
  } });
  const pane = await f.open("node build.js");
  const last = () => f.shared.filter((input) => input.activity).at(-1)?.activity.state;
  f.away = true;
  pane.prompt();
  await f.pass(10_000);
  f.away = false;
  await f.host.shareOpen();
  for (let i = 0; i < 20; i++) await f.pass(60_000);
  assert.equal(last(), "ended");
});

test("a state that arrived is not sent again, and an older one that fails late sends the newest", async (t) => {
  const answers = [];
  const f = desk(t, "win32", { workerLaunch: (input) => {
    if (input.mode !== "pane" || !input.activity) return Promise.resolve({ kind: "pane" });
    f.shared.push(input.activity.state);
    return new Promise((resolve, reject) => answers.push({ resolve: () => resolve({ kind: "pane" }), reject }));
  } });
  const pane = await f.open("node build.js");
  pane.prompt();
  await f.pass(1_000);
  const sent = f.shared.length;
  assert.equal(f.shared.at(-1), "ended");
  answers.at(-1).resolve();
  await f.pass(1_000);
  await f.host.shareOpen();
  assert.equal(f.shared.length, sent);
  answers[0].reject(new Error("away"));
  await f.pass(1_000);
  await f.host.shareOpen();
  assert.deepEqual(f.shared.slice(sent), sent > 1 ? ["ended"] : []);
});
