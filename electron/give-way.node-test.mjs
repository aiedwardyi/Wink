import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import { constants, getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { OWN_FILES } from "../scripts/build-windows-own.mjs";
import { stageGiveWay } from "./give-way.mjs";
import { createTerminalHost, workerShellArgs } from "./terminal-host.mjs";
import { spawnTerminalPty } from "./terminal-pty.mjs";

const require = createRequire(import.meta.url);
const windows = process.platform === "win32" ? {} : { skip: "Windows job objects" };
const { PRIORITY_ABOVE_NORMAL: ABOVE, PRIORITY_BELOW_NORMAL: BELOW } = constants.priority;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await wait(25)) {
    const value = check();
    if (value) return value;
  }
  throw new Error("Timed out waiting for " + what);
}

let dir;
let helper;
let leave;
// Each program asks for a higher priority, as a browser's drawing process does, and writes what it got.
const LIFT = 'const os = require("node:os"); const { spawn } = require("node:child_process"); const fs = require("node:fs");'
  + 'const [out, name, ...rest] = process.argv.slice(2);'
  + 'os.setPriority(0, os.constants.priority.PRIORITY_ABOVE_NORMAL);'
  + 'fs.appendFileSync(out, name + "=" + os.getPriority() + "\\n");'
  + 'if (rest.length) spawn(process.execPath, [__filename, out, ...rest], { detached: rest[0] === "detached", stdio: "ignore", windowsHide: true });';
// Starts a program with the flag that asks to leave the parent's job.
const LEAVE = 'using System; using System.Runtime.InteropServices; using System.Text; static class Leave {'
  + '[StructLayout(LayoutKind.Sequential)] struct Start { public int size; public IntPtr a, b, c; public int d, e, f, g, h, i, j, k; public short l, m; public IntPtr n, o, p, q; }'
  + '[StructLayout(LayoutKind.Sequential)] struct Started { public IntPtr process, thread; public int pid, tid; }'
  + '[DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string app, StringBuilder line, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr env, string cwd, ref Start start, out Started started);'
  + 'static int Main(string[] args) { var start = new Start(); start.size = Marshal.SizeOf(start); Started started;'
  + 'return CreateProcess(null, new StringBuilder("\\"" + string.Join("\\" \\"", args) + "\\""), IntPtr.Zero, IntPtr.Zero, false, 0x09000000, IntPtr.Zero, null, ref start, out started) ? 0 : Marshal.GetLastWin32Error(); } }';

before(() => {
  if (process.platform !== "win32") return;
  dir = mkdtempSync(join(tmpdir(), "give-way-"));
  helper = join(OWN_FILES, "give-way.dll");
  writeFileSync(join(dir, "lift.cjs"), LIFT);
  writeFileSync(join(dir, "leave.cs"), LEAVE);
  leave = join(dir, "leave.exe");
  execFileSync(join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), ["/nologo", "/out:" + leave, join(dir, "leave.cs")], { windowsHide: true });
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

function terminals(t, priorityHelper = helper) {
  const owner = { id: 1, mainFrame: {}, isDestroyed: () => false, send() {} };
  const host = createTerminalHost({
    authorize() {}, resolveCwd: async () => dir, owner: () => owner, freeMemory: () => 1024 ** 4,
    env: { ...process.env, USERPROFILE: dir, HOME: dir, APPDATA: dir, LOCALAPPDATA: dir },
    loadPty: () => ({ spawn: (shell, args, options) => spawnTerminalPty(require.resolve("node-pty"), shell, args, options) }),
    priorityHelper,
  });
  t.after(() => host.dispose());
  return { host, event: { sender: owner, senderFrame: owner.mainFrame } };
}
const priorities = (out, count) => until(() => {
  const rows = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n") : [];
  return rows.length === count && Object.fromEntries(rows.map((row) => row.split("=")));
}, "the programs in " + out);

test("ordinary and detached descendants stay below normal while explicit breakaway remains possible", { ...windows, timeout: 120_000 }, async (t) => {
  const { host } = terminals(t);
  const out = join(dir, "worker.txt");
  const lift = "'" + join(dir, "lift.cjs") + "' '" + out + "'";
  await host.openForBot("bot-1", { label: "W1", command: "& '" + process.execPath + "' " + lift + " child grandchild detached last; & '" + leave + "' '" + process.execPath + "' " + lift + " leaves below" });
  const below = String(BELOW);
  assert.deepEqual(await priorities(out, 6), { child: below, grandchild: below, detached: below, last: below, leaves: String(ABOVE), below: String(ABOVE) });
});

test("a program asking to leave its job gets from Git Bash what it gets outside a worker", { ...windows, timeout: 120_000 }, async t => {
  const { host } = terminals(t);
  const out = join(dir, "breakaway.txt");
  const bash = "C:/Program Files/Git/bin/bash.exe";
  const program = out => [leave, process.execPath, join(dir, "lift.cjs"), out, "left"].map(arg => arg.replaceAll("\\", "/"));
  // On a test machine that runs in a job without a way out, Windows refuses it with or without a worker.
  const outside = spawnSync(bash, ["--noprofile", "--norc", "-c", '"$@"', "bash", ...program(join(dir, "outside.txt"))], { windowsHide: true }).status;
  const args = program(join(dir, "bash.txt")).map(arg => "'" + arg + "'").join(" ");
  const command = "& '" + bash + "' --noprofile --norc -c '\"$@\"' bash " + args + "; [IO.File]::WriteAllText('" + out + "', [string]$LASTEXITCODE)";
  await host.openForBot("bot-1", { command });
  await until(() => existsSync(out) && readFileSync(out, "utf8"), "Git Bash launch");
  assert.equal(readFileSync(out, "utf8"), String(outside));
  if (!outside) await priorities(join(dir, "bash.txt"), 1);
});

test("the person's own main terminal is never held", { ...windows, timeout: 120_000 }, async (t) => {
  const { host, event } = terminals(t);
  const out = join(dir, "main.txt");
  const pane = await host.open(event, { botId: "bot-1", cols: 80, rows: 24 });
  await host.write(event, pane.id, "& '" + process.execPath + "' '" + join(dir, "lift.cjs") + "' '" + out + "' main\r");
  assert.deepEqual(await priorities(out, 1), { main: String(ABOVE) });
});

test("a truncated priority library is replaced under its original name", windows, async () => {
  const root = join(dir, "damaged");
  const staged = await stageGiveWay(root, helper);
  writeFileSync(staged, readFileSync(helper).subarray(0, 32));
  assert.equal(await stageGiveWay(root, helper), staged);
  assert.deepEqual(readFileSync(staged), readFileSync(helper));
});

test("the worker loads its own priority job outside the installation before profile commands", windows, async () => {
  const installed = join(dir, "installed");
  mkdirSync(installed);
  const source = join(installed, "give-way.dll");
  copyFileSync(helper, source);
  const staged = await stageGiveWay(join(dir, "runtime"), source);
  assert.equal(await stageGiveWay(join(dir, "runtime"), source), staged);
  rmSync(installed, { recursive: true, force: true });
  const args = workerShellArgs("worker", false, staged);
  const setup = Buffer.from(args.at(-1), "base64").toString("utf16le");
  assert.ok(args.includes("-NoProfile"));
  assert.ok(setup.indexOf("[GiveWay]::Join()") < setup.indexOf("$PROFILE."));
  const before = getPriority();
  const marker = "[Console]::Write([GiveWay]::Join())";
  for (const shell of [join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), join(process.env.ProgramFiles, "PowerShell/7/pwsh.exe")]) {
    if (!existsSync(shell)) continue;
    const result = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", "Add-Type -LiteralPath '" + staged + "'; " + marker], { windowsHide: true, encoding: "utf8" });
    assert.equal(result, "True");
  }
  assert.equal(getPriority(), before);
});

test("a missing priority library still lets a command start without a helper process", windows, async t => {
  const { host } = terminals(t, join(dir, "missing.dll"));
  const out = join(dir, "missing.txt");
  let started = 0;
  const count = () => { started++; };
  subscribe("child_process", count);
  try {
    await host.openForBot("bot-1", { command: "[IO.File]::WriteAllText('" + out + "', 'ok')" });
    await until(() => existsSync(out) && readFileSync(out, "utf8") === "ok", "fallback command");
  } finally { unsubscribe("child_process", count); }
  assert.equal(started, 0);
});
