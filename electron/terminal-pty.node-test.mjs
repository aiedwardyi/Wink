import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { spawnTerminalPty } from "./terminal-pty.mjs";

const require = createRequire(import.meta.url);
const windows = process.platform === "win32" ? {} : { skip: "ConPTY is Windows only" };
const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");

function open(t) {
  const pty = spawnTerminalPty(require.resolve("node-pty"), shell, ["/d", "/q"], { name: "xterm-256color", cols: 120, rows: 30, cwd: process.cwd(), env: process.env, useConptyDll: true });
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
      resolve();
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
