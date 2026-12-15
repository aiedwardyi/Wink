import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { translate } from "./i18n.mjs";
import * as terminal from "./terminal-launch.mjs";

const fixtureBin = join(import.meta.dirname, "../test/fixtures/windows");
const quote = (value) => `'${value.replaceAll("'", "''")}'`;

// The stub runs in the calling PowerShell, without a second command shell for a batch file.
function stub(dir, name, call, code = 0, stage) {
  const copy = stage ? `Copy-Item -LiteralPath ${quote(join(dir, stage[0]))} -Destination ${quote(stage[1])}` : "";
  writeFileSync(join(dir, `${name}.ps1`), `\ufeffAdd-Content -LiteralPath ${quote(join(dir, "calls.txt"))} -Encoding UTF8 -Value "${call}"\n${copy}\nexit ${code}`);
}

// Stands in for the HKCU registry layer so no test writes this PC's real PATH.
const FAKE_USER_PATH = "$global:userPathWrites = @(); $winkUserPath = @{ Read = { '%SystemRoot%\\keep' }; Machine = { '' }; Write = { param($value) $global:userPathWrites += $value; Write-Host ('user-path-write:' + $value) }; Broadcast = {} }";

for (const shell of ["powershell.exe", "pwsh.exe"]) {
  for (const scenario of ["success", "failure", "npm present", "npm missing", "winget failure", "winget missing", "irm Claude install", "irm Codex install", "irm failure", "installer exit"]) {
    test(`${shell}: ${scenario}`, { skip: process.platform !== "win32" }, () => {
      const dir = mkdtempSync(join(tmpdir(), "wink-engine-install-"));
      const bin = join(dir, "fresh-bin");
      const claude = scenario === "irm Claude install";
      const home = join(dir, "fresh home");
      const nativeBin = join(home, ".local", "bin");
      mkdirSync(bin);
      const log = join(dir, "calls.txt");
      try {
        if (claude) {
          mkdirSync(nativeBin, { recursive: true });
          stub(dir, "staged-claude", "signin $args");
        }
        stub(dir, "install", "install", scenario === "failure" ? 7 : 0, claude && ["staged-claude.ps1", join(nativeBin, "claude.ps1")]);
        stub(dir, "fresh-bin/signin", "signin");
        stub(dir, "staged-npm", "npm");
        if (scenario === "npm present") stub(dir, "npm", "npm");
        if (scenario !== "winget missing") stub(dir, "winget", "winget", scenario === "winget failure" ? 8 : 0, ["staged-npm.ps1", join(dir, "npm.ps1")]);
        const npm = scenario.startsWith("winget") || scenario.startsWith("npm");
        const command = scenario === "installer exit" ? "Write-Output 'installer-output'; Invoke-Expression 'exit 7'"
          // The real Codex installer stops at "Start Codex now? [y/N]" unless CODEX_NON_INTERACTIVE is set.
          : scenario === "irm Codex install" ? "function Invoke-RestMethod { 'if ($env:CODEX_NON_INTERACTIVE -ne ''1'') { throw ''Start Codex now? [y/N]'' }; install' }\nirm https://chatgpt.com/codex/install.ps1 | iex"
          : scenario.startsWith("irm") ? `function Invoke-RestMethod { '${scenario === "irm failure" ? "Write-Error stub-failure" : "install"}' }\nirm https://stub.invalid/install.ps1 | iex`
            : npm ? "npm install -g stub" : "install";
        const script = terminal.buildInstallScript({ command, needsNode: true, signInCommand: claude ? "claude auth login" : "signin", driverKind: claude ? "claudeAgent" : "codex" }, "win32");
        // Keep PATH refresh on the stub tools.
        const harness = `class Environment { static [string] GetEnvironmentVariable([string] $name, [string] $target) { return $env:WINK_TEST_PATH } }\n${FAKE_USER_PATH}\n$env:Path=${quote(`${dir};${fixtureBin}`)}\n& {\n${script}\n}\nWrite-Output 'parent-alive'`;
        const result = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")], {
          encoding: "utf8", windowsHide: true, timeout: 30000,
          env: { ...process.env, ...(claude ? { USERPROFILE: home, HOME: home } : {}), LOCALAPPDATA: dir, WINK_TEST_PATH: `${dir};${bin};${fixtureBin}` },
        });
        assert.ifError(result.error);
        const calls = (() => { try { return readFileSync(log, "utf8").trim().split(/\r?\n/); } catch { return []; } })();
        const expected = claude ? ["install", "signin auth login"]
          : ["success", "irm Codex install"].includes(scenario) ? ["install", "signin"]
            : scenario === "failure" ? ["install"]
              : scenario === "npm present" ? ["npm", "signin"]
                : scenario === "npm missing" ? ["winget", "npm", "signin"]
                  : scenario === "winget failure" ? ["winget"] : [];
        assert.deepEqual(calls, expected, `${result.stdout}\n${result.stderr}`);
        // Success closes the window; any failure leaves it open on the error.
        const failed = ["failure", "installer exit", "irm failure", "winget failure", "winget missing"].includes(scenario);
        if (failed) assert.match(result.stdout, /parent-alive/, `${result.stdout}\n${result.stderr}`);
        else {
          assert.doesNotMatch(result.stdout, /parent-alive/);
          assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        }
        if (scenario === "installer exit") assert.match(result.stdout, /installer-output/);
        if (["winget failure", "winget missing"].includes(scenario)) assert.match(result.stdout, /Node\.js didn't install\..*https:\/\/nodejs\.org/);
        if (["failure", "installer exit"].includes(scenario)) assert.match(result.stdout, /The install didn't finish\./);
        if (scenario === "irm failure") assert.ok(result.stderr, "PowerShell error stays visible");
        // Said as it is written: a window that closed never reaches the line after the script.
        assert.deepEqual([...result.stdout.matchAll(/^user-path-write:(.*?)\r?$/gm)].map((match) => match[1]), claude ? [`%SystemRoot%\\keep;${nativeBin}`] : []);
        assert.equal(result.stdout.includes(`Done: Wink added ${nativeBin} to your PATH.`), claude);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
}

test("powershell.exe: a skipped Git approval says so and G asks again in the same window", { skip: process.platform !== "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "wink-engine-install-"));
  const log = join(dir, "calls.txt");
  try {
    stub(dir, "winget", "winget", 1);
    stub(dir, "install", "install");
    stub(dir, "signin", "signin");
    const script = terminal.buildInstallScript({ command: "install", signInCommand: "signin", driverKind: "grokAgent", needsGit: true }, "win32");
    // G on the first ask, Enter on the second: the window's own keys, faked.
    const keys = "class Console { static [int] $asked = 0; static [object] ReadKey([bool] $hide) { [Console]::asked++; return [pscustomobject]@{ Key = $(if ([Console]::asked -eq 1) { 'G' } else { 'Enter' }) } } }";
    const harness = `class Environment { static [string] GetEnvironmentVariable([string] $name, [string] $target) { return $env:WINK_TEST_PATH } }\n${keys}\n${FAKE_USER_PATH}\n$env:Path=${quote(`${dir};${fixtureBin}`)}\n& {\n${script}\n}`;
    const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")], {
      encoding: "utf8", windowsHide: true, timeout: 30000, env: { ...process.env, LOCALAPPDATA: dir, HOME: dir, USERPROFILE: dir, WINK_TEST_PATH: `${dir};${fixtureBin}` },
    });
    assert.ifError(result.error);
    assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["winget", "winget", "install", "signin"], `${result.stdout}\n${result.stderr}`);
    assert.equal(result.stdout.match(/Git was skipped\. Chat works without it; Git is only needed for code projects\. Press G to ask for Git again, or any other key to go on\./g)?.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("powershell.exe runs the install window's file as written, Korean included, and deletes it", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wink-engine-install-"));
  try {
    let args;
    const run = (_file, argv) => {
      args = argv;
      const child = new EventEmitter();
      queueMicrotask(() => { child.emit("spawn"); child.emit("exit", 0, null); });
      return child;
    };
    const install = { driverKind: "stubAgent", command: "Write-Output 'installed'", signInCommand: "Write-Output 'signed'", locale: "ko" };
    assert.equal(await terminal.openInstallTerminal(install, "win32", run, { pathEnv: "", tempDir: dir }), true);
    const file = args.at(-1);
    // PowerShell reads the file the same way under -File; -Command only to get UTF-8 output back.
    const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; & '${file.replaceAll("'", "''")}'`], { encoding: "utf8", windowsHide: true, timeout: 30000, env: { ...process.env, PATH: `${fixtureBin};${process.env.PATH}` } });
    assert.ifError(result.error);
    const lines = result.stdout.trim().split(/\r?\n/);
    assert.deepEqual(lines, [translate("ko", "install.installing", { name: translate("ko", "install.theEngine") }), "installed", "signed"], `${result.stdout}\n${result.stderr}`);
    assert.equal(existsSync(file), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [outcome, code] of [["succeeds", 0], ["fails", 7]]) {
  test(`the install window Wink opens ${outcome === "succeeds" ? "closes itself" : "stays open"} when the install ${outcome}`, { skip: process.platform !== "win32" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "wink-engine-install-"));
    let window;
    try {
      let args;
      const run = (_file, argv) => {
        args = argv;
        const child = new EventEmitter();
        queueMicrotask(() => { child.emit("spawn"); child.emit("exit", 0, null); });
        return child;
      };
      assert.equal(await terminal.openInstallTerminal({ driverKind: "stubAgent", command: `exit ${code}` }, "win32", run, { pathEnv: "", tempDir: dir }), true);
      // The window's own shell and flags (-NoExit -File), hidden; open stdin is the user who has not typed yet.
      assert.deepEqual(args.slice(0, 3), ["/c", "start", ""]);
      window = spawn(args[3], args.slice(4), { windowsHide: true, stdio: "pipe", env: { ...process.env, PATH: `${fixtureBin};${process.env.PATH}` } });
      window.stderr.resume();
      let out = "";
      const ended = await new Promise((resolve, reject) => {
        const guard = setTimeout(() => reject(new Error(`neither closed nor prompted:\n${out}`)), 30000);
        const done = (value) => { clearTimeout(guard); resolve(value); };
        window.stdout.on("data", (chunk) => { out += chunk; if (/^PS [^\n]*> $/m.test(out)) done("prompt"); });
        window.once("exit", (status) => done(`exit ${status}`));
      });
      assert.equal(ended, code === 0 ? "exit 0" : "prompt", out);
      if (code !== 0) assert.match(out, /The install didn't finish\./);
    } finally {
      if (window && window.exitCode === null && window.signalCode === null) {
        window.stdin.end();
        await once(window, "close");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
