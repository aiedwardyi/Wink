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
  const owner = f.owner = { id: 1, mainFrame: {}, isDestroyed: () => false, send() {} };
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

const IDLE = "\x1b[2J\x1b[H● All done\r\n\r\n❯ \r\n";
for (const platform of Object.keys(SHELLS)) for (const [end, command, act] of [
  ["a script ends", "node build.js", (pane) => { pane.child.data("built\r\n"); pane.prompt(); }],
  ["Claude ends and its shell is back", "claude go", (pane) => { pane.child.data("bye\r\n"); pane.prompt(); }],
  ["Codex ends and its shell is back", "codex go", (pane) => { pane.child.data("bye\r\n"); pane.prompt(); }],
  ["Claude stands idle without a report", "claude go", (pane) => pane.child.data(IDLE)],
  ["the shell dies", "claude go", (pane) => pane.child.exit({ exitCode: 1 })],
]) {
  test(`${platform}: ${end} and the bot is told once`, { skip: platform === "win32" && process.platform !== "win32" }, async (t) => {
    const f = desk(t, platform);
    const pane = await f.open(command);
    act(pane);
    for (let i = 0; i < 20; i++) await f.pass(10_000);
    assert.equal(f.notes.length, 1, JSON.stringify(f.notes.map((note) => note.text.split("\n")[0])));
  });
}

for (const platform of Object.keys(SHELLS)) {
  test(`${platform}: a command a person typed ends and nobody is told`, { skip: platform === "win32" && process.platform !== "win32" }, async (t) => {
    const f = desk(t, platform);
    const pane = await f.open("node build.js");
    pane.prompt();
    for (let i = 0; i < 20; i++) await f.pass(10_000);
    f.host.write({ sender: f.owner, senderFrame: f.owner.mainFrame }, pane.sessionId, "npm test\r");
    pane.child.data(`${SHELLS[platform].start(pane.sessionId, "npm test")}npm test\r\n`);
    await f.pass(1_000);
    pane.prompt(2);
    for (let i = 0; i < 20; i++) await f.pass(10_000);
    assert.equal(f.notes.length, 1, JSON.stringify(f.notes.map((note) => note.text.split("\n")[0])));
  });

  test(`${platform}: each of two commands a bot typed one after the other is told once`, { skip: platform === "win32" && process.platform !== "win32" }, async (t) => {
    const f = desk(t, platform);
    const pane = await f.open("node build.js");
    for (const [n, line] of [[1, "node next.js"], [2]]) {
      pane.prompt(n);
      for (let i = 0; i < 20; i++) await f.pass(10_000);
      assert.equal(f.notes.length, n);
      if (!line) continue;
      await f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: `${line}\r` });
      pane.child.data(`${SHELLS[platform].start(pane.sessionId, line)}${line}\r\n`);
      await f.pass(1_000);
    }
  });
}

// A paste runs line by line, and only PowerShell says which line a start mark stands for.
for (const platform of ["darwin", "linux"]) for (const [end, act, told] of [
  ["its last line ends", (pane) => pane.prompt(2), /^FINISHED: /],
  ["its last line leaves the shell", (pane) => pane.child.exit({ exitCode: 0 }), /^FINISHED: /],
  ["its last line fails and takes the shell along", (pane) => pane.child.exit({ exitCode: 9 }), /^EXITED: pane shell ended with code 9 /],
]) {
  test(`${platform}: a start of two lines is told once, and only when ${end}`, async (t) => {
    const f = desk(t, platform);
    const pane = await f.open("echo ready\nexec ./build");
    pane.prompt();
    pane.child.data(`${SHELLS[platform].start(pane.sessionId)}building\r\n`);
    for (let i = 0; i < 20; i++) await f.pass(10_000);
    assert.deepEqual(f.notes, []);
    act(pane);
    for (let i = 0; i < 20; i++) await f.pass(10_000);
    assert.equal(f.notes.length, 1, JSON.stringify(f.notes.map((note) => note.text.split("\n")[0])));
    assert.match(f.notes[0].text, told);
  });
}

test("a command that fails keeps the end of an earlier one that could not be told yet", { skip: process.platform !== "win32" }, async (t) => {
  const f = desk(t, "win32");
  const pane = await f.open("node first.js");
  f.away = true;
  pane.prompt();
  await f.pass(10_000);
  await f.host.sendBot("bot-1", { sessionId: pane.sessionId, generation: pane.generation, text: "exit 9\r" });
  pane.child.data(SHELLS.win32.start(pane.sessionId, "exit 9"));
  pane.child.exit({ exitCode: 9 });
  f.away = false;
  for (let i = 0; i < 20; i++) await f.pass(10_000);
  assert.deepEqual(f.notes.map((note) => note.text.split(":")[0]).sort(), ["EXITED", "FINISHED"]);
});
