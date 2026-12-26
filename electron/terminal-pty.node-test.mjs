import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callTool } from "../server/drivers/terminal-proxy.ts";
import { terminalSendResponse } from "../server/terminal-snapshot.ts";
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
