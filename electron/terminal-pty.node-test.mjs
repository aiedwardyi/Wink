import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callTool } from "../server/drivers/terminal-proxy.ts";
import { terminalSendResponse } from "../server/terminal-snapshot.ts";
import { OWN_FILES } from "../scripts/build-windows-own.mjs";
import { createTerminalBridge, terminalReadGrant } from "./terminal-bridge.mjs";
import { createTerminalHost } from "./terminal-host.mjs";
import { spawnTerminalPty } from "./terminal-pty.mjs";

const require = createRequire(import.meta.url);
const windows = process.platform === "win32" ? {} : { skip: "ConPTY is Windows only" };
const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");

function open(t, file = shell, args = ["/d", "/q"], options = { name: "xterm-256color", cols: 120, rows: 30, cwd: process.cwd(), env: process.env, useConptyDll: true }) {
  const pty = spawnTerminalPty(require.resolve("node-pty"), file, args, options);
  const seen = { text: "" };
  const waits = new Set();
  pty.onData((text) => {
    seen.text = (seen.text + text).slice(-20_000);
    for (const check of waits) check();
  });
  t.after(() => pty.terminate());
  const shows = (text) => new Promise((resolve) => {
    const check = () => {
      if (!seen.text.includes(text)) return;
      waits.delete(check);
      resolve(seen.text);
    };
    waits.add(check);
    check();
  });
  return { pty, shows };
}

const threads = () => Number(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${process.pid}).Threads.Count`], { windowsHide: true, encoding: "utf8" }));

test("open terminals share one output reader instead of a thread each", windows, async (t) => {
  const first = open(t);
  await first.shows(">");
  const before = threads();
  const panes = Array.from({ length: 8 }, () => open(t));
  await Promise.all(panes.map((pane) => pane.shows(">")));
  // Its own thread and ConPTY's exit watch; a third would be a reader, about 12 MB for each terminal.
  const each = (threads() - before) / panes.length;
  assert.ok(each < 2.5, `${each} threads for each open terminal`);
});

test("closing or dropping one terminal in full output leaves the others working", windows, async (t) => {
  const [flood, dropped, quiet] = [open(t), open(t), open(t)];
  await Promise.all([flood, dropped, quiet].map((pane) => pane.shows(">")));
  for (const pane of [flood, dropped]) {
    await pane.pty.write("for /l %i in (1,1,1000000) do @echo row-%i\r");
    await pane.shows("row-200");
  }
  const ended = new Promise((resolve) => flood.pty.onExit(resolve));
  await flood.pty.kill();
  await ended;
  await flood.pty.exited;
  await dropped.pty.terminate();
  await quiet.pty.write("echo still-%OS%\r");
  await quiet.shows("still-Windows_NT");
  const next = open(t);
  await next.shows(">");
  await next.pty.write("exit 7\r");
  assert.deepEqual(await new Promise((resolve) => next.pty.onExit(resolve)), { exitCode: 7 });
});

// In a process of its own: Windows holds the loaded files until it ends.
const packagedPanes = `
const { modulePath, shell } = JSON.parse(process.env.PACKAGED_PANES);
const open = () => {
  const pty = spawnTerminalPty(modulePath, shell, ["/d", "/q"], { name: "xterm-256color", cols: 80, rows: 30, cwd: process.cwd(), env: process.env, useConptyDll: true });
  let text = "", check = () => {};
  // Without a terminal's answer to "who are you", Windows holds the first output back for 3 seconds.
  pty.onData((data) => { if (data.includes("\\x1b[c")) pty.write("\\x1b[?61c"); text += data; check(); });
  const ended = new Promise((resolve) => pty.onExit(({ exitCode }) => resolve(exitCode)));
  const shows = (what) => new Promise((resolve) => { check = () => { if (text.includes(what)) resolve(); }; check(); });
  return { pty, ended, shows };
};
const pane = open();
await pane.shows(">");
await pane.pty.resize(97, 30);
await pane.pty.write("mode con\\r");
await pane.shows("97");
const agent = fork(path.join(path.dirname(modulePath), "conpty_console_list_agent.js"), [String(pane.pty.pid)], { silent: true });
const consoles = await new Promise((resolve) => agent.on("message", (message) => resolve(message.consoleProcessList)));
// Read from outside: process.report takes the process down now and then while a terminal thread runs.
const loaded = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-Process -Id " + process.pid + ").Modules.FileName"], { windowsHide: true, encoding: "utf8" }).split(/\\r?\\n/).filter((file) => /\\.node$/.test(file));
await pane.pty.write("exit 7\\r");
const code = await pane.ended;
for (let turn = 0; turn < 200; turn++) {
  const { pty, ended, shows } = open();
  await shows(">");
  pty.write("exit\\r").catch(() => {});
  if (turn % 4) await new Promise((resolve) => setTimeout(resolve, turn % 4 * 4));
  pty.kill().catch(() => {});
  await ended;
  await pty.exited;
}
console.log(JSON.stringify({ code, listed: consoles.includes(pane.pty.pid), loaded }));
process.exit(0);
`;

test("a terminal that ends never closes a file that was opened since", { ...windows, timeout: 60_000 }, async (t) => {
  const files = [];
  t.after(() => { for (const file of new Set(files)) try { fs.closeSync(file); } catch {} });
  const panes = Array.from({ length: 24 }, () => open(t, shell, ["/d", "/c", "exit"]));
  let running = panes.length;
  for (const { pty } of panes) pty.exited.then(() => { running--; });
  let top = 0;
  while (running) {
    const file = fs.openSync(shell, "r");
    // A number below the top is one a terminal gave back: keep a file of ours on it.
    if (file < top) files.push(file);
    else { top = file; fs.closeSync(file); }
    await new Promise(setImmediate);
  }
  const stands = (file) => { try { return Boolean(fs.fstatSync(file)); } catch { return false; } };
  assert.ok(files.length > 0);
  // The same number twice means somebody else closed our file in between.
  assert.deepEqual(files.filter((file, i) => files.indexOf(file) !== i || !stands(file)), []);
});

test("a pane works with the terminal files as Windows gets them, also when it is killed while it ends", { ...windows, timeout: 180_000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packaged-pty-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const source = path.dirname(path.dirname(require.resolve("node-pty")));
  const release = path.join(dir, "build", "Release");
  for (const name of ["package.json", "lib", "prebuilds/win32-x64"]) fs.cpSync(path.join(source, name), path.join(dir, name), { recursive: true });
  fs.cpSync(path.join(source, "prebuilds/win32-x64/conpty"), path.join(release, "conpty"), { recursive: true });
  fs.copyFileSync(path.join(OWN_FILES, "conpty.node"), path.join(release, "conpty.node"));
  const script = path.join(dir, "panes.mjs");
  fs.writeFileSync(script, `import { execFileSync, fork } from "node:child_process";\nimport path from "node:path";\nimport { spawnTerminalPty } from ${JSON.stringify(new URL("./terminal-pty.mjs", import.meta.url).href)};\n${packagedPanes}`);
  const output = execFileSync(process.execPath, [script], { cwd: dir, windowsHide: true, encoding: "utf8", env: { ...process.env, PACKAGED_PANES: JSON.stringify({ modulePath: path.join(dir, "lib/index.js"), shell }) } });
  const { code, listed, loaded } = JSON.parse(output);
  assert.equal(code, 7);
  assert.ok(listed);
  assert.deepEqual(loaded.map((file) => fs.realpathSync.native(file)), [fs.realpathSync.native(path.join(release, "conpty.node"))]);
});

// Codex 0.180.0 knows a paste on Windows only by its speed: codex-rs/tui/src/bottom_pane/paste_burst.rs:160 and :477, chat_composer.rs:3327 (Enter) and :3996 (any other key), and codex-rs/tui/src/startup_draft_input.rs:262 (no Ctrl or Alt key while it starts). Muse 1.5.5 has no open source and is held to the same rule.
const codexBox = `
let box = "", fast = 0, last = 0, paste = 0;
process.stdin.setRawMode(true).on("data", (data) => {
  const now = performance.now();
  // The Windows console keeps the paste marks to itself.
  for (const key of String(data).replace(/\\x1b\\[20[01]~/g, "").match(/\\x1b+\\[[\\d;]*[^\\d;]|[^]/gu) ?? []) {
    if (key === "\\x04") console.log("\\nbox closed");
    else if (key === "\\r") {
      if (now < paste) box += "\\n";
      else { sent(box); box = ""; }
    } else if (key[0] === "\\x1b") paste = /^\\x1b\\x1b|;[3-8]/.test(key) ? paste : 0;
    else {
      fast = now - last <= 8 ? fast + 1 : 1;
      last = now;
      if (fast >= 3) paste = now + 120;
      box += key;
      process.stdout.write(key);
    }
  }
});
console.log("box ready");
`;

// Gemini CLI 0.73.0 sends the text of its last frame (bundle/interactiveCli-4RVOVUZV.js:22640) and takes an Enter within 30 ms of a letter as a new line (chunk-O37JZ627.js:12101).
const geminiBox = `
let box = "", drawn = "", last = 0;
process.stdin.setRawMode(true).on("data", (data) => {
  for (const key of String(data).replace(/\\x1b\\[20[01]~/g, "").match(/\\x1b+\\[[\\d;]*[^\\d;]|[^]/gu) ?? []) {
    if (key === "\\x04") console.log("\\nbox closed");
    else if (key === "\\r") {
      if (drawn !== box || performance.now() - last <= 30) box += "\\n";
      else { sent(box); box = drawn = ""; }
    } else if (key[0] === "\\x1b") last = 0;
    else {
      last = performance.now();
      box += key;
      setTimeout(() => { process.stdout.write(box.slice(drawn.length)); drawn = box; }, 50);
    }
  }
});
console.log("box ready");
`;

for (const [engine, box] of [["codex", codexBox], ["muse", codexBox], ["gemini", geminiBox]]) test(`every way to type a line into ${engine} sends it`, { ...windows, timeout: 90_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane-enter-"));
  const record = path.join(dir, "sent.jsonl");
  fs.writeFileSync(record, "");
  fs.writeFileSync(path.join(dir, "box.cjs"), `const sent = (line) => require("fs").appendFileSync(${JSON.stringify(record)}, JSON.stringify(line) + "\\n");${box}`);
  fs.writeFileSync(path.join(dir, `${engine}.cmd`), `@"${process.execPath}" "%~dp0box.cjs"\r\n`);
  let shows;
  const host = createTerminalHost({
    authorize() {}, owner: () => ({ id: 1, isDestroyed: () => false, send() {} }), resolveCwd: async () => dir,
    loadPty: () => ({ spawn: (...start) => { const pane = open(t, ...start); shows = pane.shows; return pane.pty; } }),
  });
  const bridge = createTerminalBridge({ host });
  t.after(async () => { await host.dispose(); await bridge.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const access = await bridge.start();
  const { sessionId, generation } = await host.openForBot("bot", { label: "W", command: `& '${path.join(dir, `${engine}.cmd`)}'` });
  await shows("box ready");
  const config = { host: access.url, token: terminalReadGrant(access.token, "bot"), botId: "bot" };
  const ways = {
    "terminal_send": (line) => callTool("terminal_send", fetch, config, { sessionId, generation, text: `${line}\n` }),
    "the send box": (line) => terminalSendResponse(access, "bot", { sessionId, generation, text: `${line}\n` }),
    "the send box, pasted": (line) => terminalSendResponse(access, "bot", { sessionId, generation, text: line, paste: true }),
    // Text and Enter in one write: Gemini has not drawn the text by then.
    ...engine !== "gemini" && { "the chat box": (line) => host.sendBot("bot", { sessionId, generation, text: `${line}\n` }) },
  };
  for (const [way, type] of Object.entries(ways)) await type(way);
  await host.sendBot("bot", { sessionId, generation, text: "\x04" });
  await shows("box closed");
  assert.deepEqual(fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line)), Object.keys(ways));
});
