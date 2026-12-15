import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { helperLine, helperScript } from "./helper-runner.mjs";
import { createRemoteHosts } from "./terminal-remote.mjs";

function runFixture(dir, script) {
  const env = {
    SystemRoot: process.env.SystemRoot, Path: dir + ";" + dirname(process.execPath),
    USERPROFILE: dir, CODEX_HOME: dir, ORBIT_URL: "http://fixture.invalid", ORBIT_MSG_AUTH: "fixture",
  };
  const powershell = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const stub = "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec,$MaximumRedirection) [Console]::WriteLine($Body) }\n";
  return spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(stub + script, "utf16le").toString("base64")],
    { cwd: dir, env, windowsHide: true, encoding: "utf8" });
}

test("a missing helper reports start and failure instead of leaving its claim open", { skip: process.platform !== "win32" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "missing-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = "a".repeat(36);
  const result = runFixture(dir, helperScript(run, ["missing-fixture-helper"]));
  assert.equal(result.status, 1);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)), [
    { run, event: "start" }, { run, event: "exit", code: 1 },
  ]);
});

test("the remote probe and helper both resolve a package shim with no native command", { skip: process.platform !== "win32" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "remote package "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const account = "fixture@example.invalid";
  const part = Buffer.from(JSON.stringify({ email: account })).toString("base64url");
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { id_token: "test." + part + ".test" } }));
  writeFileSync(join(dir, "codex.cmd"), '@node "%~dp0\\cli.js" %*\r\n');
  writeFileSync(join(dir, "cli.js"), 'require("fs").writeFileSync("marker", process.argv[2])');
  const remote = createRemoteHosts({
    hosts: () => ({ work: { ssh: "work", root: "D:/fixture", account, enabled: true } }),
    ssh: async (_target, script, input) => {
      if (input) return "";
      const result = runFixture(dir, "function Get-CimInstance { @{ FreePhysicalMemory = 16777216 } }\n" + script);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    },
  });
  const run = "a".repeat(36);
  await remote.open({ name: "work", command: "codex review", run, slot: { port: 40123, starting: 0 } });
  const result = runFixture(dir, helperScript(run, ["codex", "review"]));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, "marker"), "utf8"), "review");
});

test("registered helper paths and arguments keep every Windows single quote exactly once", () => {
  for (const mark of ["'", "‘", "’", "‚", "‛"]) {
    const executable = `C:\\Users\\O${mark}Connor\\claude.exe`;
    const args = [`Review A${mark}B and C${mark}${mark}D`, "--settings", `D:\\it${mark}s here.json`];
    const run = "a".repeat(36);
    const line = helperLine(run, { executable, args }, undefined, { PATH: "" });
    assert.equal(Buffer.from(line.split(" ").at(-1), "base64").toString("utf16le"), helperScript(run, [executable, ...args]));
  }
});

test("rewritten Windows notifications keep the script policy and the remote mailbox path", async () => {
  const host = { ssh: "work", root: "D:/work", account: "fixture@example.invalid", enabled: true };
  const remote = createRemoteHosts({
    hosts: () => ({ work: host }),
    ssh: async () => JSON.stringify({ account: host.account, free: 16 * 1024 ** 3 }),
  });
  const line = await remote.open({ name: "work", command: "codex -c 'notify=old' 'review'", run: "a".repeat(36), slot: { port: 40123, starting: 0 } });
  const script = Buffer.from(line.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString("utf8");
  assert.doesNotMatch(script, /notify=old/);
  assert.match(script.replaceAll("''", "'"), /notify=\['powershell.exe','-NoProfile','-ExecutionPolicy','Bypass','-File','D:\/work\/bin\/orbit-msg.ps1','--notify','last-assistant-message'\]/);
});

test("managed helper wraps literal arguments before clearing launch-only variables", () => {
  const worker = { executable: "codex", args: ["review & compare"], clearEnv: ["LAUNCH_ONLY"] };
  const line = helperLine("a".repeat(36), worker, undefined, { PATH: "" });
  assert.match(line, /^try \{ .*powershell\.exe.* \} finally \{ Remove-Item Env:LAUNCH_ONLY /);
  const encoded = line.match(/[A-Za-z0-9+/=]{100,}/)[0];
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(script, /"review & compare"/);
  assert.doesNotMatch(script, /LAUNCH_ONLY/);
});

test("remote account probe accepts token-only and explicit login modes, rejecting key mode", async () => {
  let probe;
  const remote = createRemoteHosts({
    hosts: () => ({ work: { ssh: "work", root: "D:/work", account: "fixture@example.invalid", enabled: true } }),
    ssh: async (_target, script) => { probe = script; return JSON.stringify({ account: "other" }); },
  });
  await assert.rejects(remote.open({ name: "work", command: "codex review", slot: { port: 40123, starting: 0 } }), /another account/);
  assert.match(probe, /\(\$null -eq \$auth\.auth_mode -or \$auth\.auth_mode -eq 'chatgpt'\)/);
  assert.match(probe, /!\$env:OPENAI_API_KEY -and !\$env:CODEX_API_KEY/);
});

test("remote helper resolves an npm-only command on the launching PC", { skip: process.platform !== "win32" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "remote shim's "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "claude.cmd"), '@node "%~dp0\\cli.js" %*\r\n');
  writeFileSync(join(dir, "cli.js"), 'require("fs").writeFileSync("marker", JSON.stringify(process.argv.slice(2))); process.exit(7)');
  const env = { SystemRoot: process.env.SystemRoot, Path: dir + ";" + dirname(process.execPath), ORBIT_URL: "http://fixture.invalid", ORBIT_MSG_AUTH: "fixture" };
  const script = "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec,$MaximumRedirection) }\n"
    + helperScript("a".repeat(36), ["claude", "a & b", "two words"]);
  const powershell = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { cwd: dir, env, windowsHide: true, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "marker"), "utf8")), ["a & b", "two words"]);
});

test("registered npm shim runs once with literal arguments and reports its exit", { skip: process.platform !== "win32" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "helper shim's "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "codex.cmd"), '@node "%~dp0\\cli.js" %*\r\n');
  writeFileSync(join(dir, "cli.js"), 'require("fs").appendFileSync("marker", JSON.stringify(process.argv.slice(2))); process.exit(7)');
  const env = { SystemRoot: process.env.SystemRoot, Path: dir + ";" + dirname(process.execPath), ORBIT_URL: "http://fixture.invalid", ORBIT_MSG_AUTH: "fixture" };
  const line = helperLine("a".repeat(36), "codex 'a & $b' 'don''t' ''", undefined, env);
  const script = "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec,$MaximumRedirection) [Console]::WriteLine($Body) }\n"
    + Buffer.from(line.split(" ").at(-1), "base64").toString("utf16le");
  const powershell = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { cwd: dir, env, windowsHide: true, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "marker"), "utf8")), ["a & $b", "don't", ""]);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)).map(r => [r.event, r.code]), [["start", undefined], ["exit", 7]]);
});

test("short helper retries a lost start acknowledgment before delivering exit", { skip: process.platform !== "win32" }, () => {
  const script = [
    "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec,$MaximumRedirection) [Console]::WriteLine($Body); if (++$script:calls -eq 1) { throw 'lost' } }",
    "$script:calls = 0",
    helperScript("b".repeat(36), [process.execPath, "-e", "process.exit(0)"]),
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ORBIT_URL: "http://fixture.invalid", ORBIT_MSG_AUTH: "fixture" },
    windowsHide: true, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line).event), ["start", "start", "exit"]);
});

test("a short offline helper queues its start and exit together", { skip: process.platform !== "win32" }, t => {
  const profile = mkdtempSync(join(tmpdir(), "helper-offline-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const script = "function Invoke-RestMethod { throw 'offline' }\n" + helperScript("c".repeat(36), [process.execPath, "-e", "process.exit(0)"], profile);
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ORBIT_URL: "http://127.0.0.1:9", ORBIT_MSG_AUTH: "fixture" },
    windowsHide: true, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const dir = join(profile, "mailbox-outbox");
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  const entry = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
  assert.equal(entry.retryStart, true);
  assert.deepEqual(entry.payload, { run: "c".repeat(36), event: "exit", code: 0 });
});

for (const local of [true, false]) {
  test(`lost exit receipt leaves promptly and queues only at origin (local=${local})`, { skip: process.platform !== "win32" }, () => {
    const profile = mkdtempSync(join(tmpdir(), "helper-outbox-"));
    try {
      const run = "f".repeat(36);
      const script = [
        "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec,$MaximumRedirection) $eventName = ($Body | ConvertFrom-Json).event; [Console]::WriteLine($eventName); if ($eventName -eq 'exit') { throw 'offline' } }",
        helperScript(run, [process.execPath, "-e", "process.exit(7)"], profile),
      ].join("\n");
      const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ORBIT_PANE: "p", ORBIT_BOT: "bot", ORBIT_TEACHER: "bot", ORBIT_MSG_AUTH: "fixture", ORBIT_URL: local ? "http://127.0.0.1:8799" : "http://localhost:40123" };
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env, windowsHide: true, encoding: "utf8", timeout: 4000 });
      assert.equal(result.status, 7, result.stderr);
      assert.deepEqual(result.stdout.trim().split(/\r?\n/).filter(s => s === "start" || s === "exit"), ["start", "exit"]);
      if (local) {
        const dir = join(profile, "mailbox-outbox");
        const files = readdirSync(dir);
        assert.equal(files.length, 1);
        const queued = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
        assert.deepEqual(queued.payload, { run, event: "exit", code: 7 });
        assert.equal(queued.headers["X-Orbit-Helper"], "1");
      } else assert.deepEqual(readdirSync(profile), []);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
}

for (const code of [0, 7]) {
  test(`registered native fixture reports exit ${code} after start`, { skip: process.platform !== "win32" }, () => {
    const script = [
      "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec) [Console]::WriteLine($Body) }",
      helperScript("a".repeat(36), [process.execPath, "-e", `process.exit(${code})`]),
    ].join("\n");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      windowsHide: true, encoding: "utf8", timeout: 10000,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ORBIT_URL: "http://fixture.invalid", ORBIT_MSG_AUTH: "fixture" },
    });
    assert.equal(result.status, code, result.stderr);
    const receipts = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(receipts.map(r => r.event), ["start", "exit"]);
    assert.equal(receipts[1].code, code);
  });
}
