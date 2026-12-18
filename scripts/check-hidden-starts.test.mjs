import { describe, expect, it } from "vitest";
import { checkHiddenStarts, hiddenStartHits } from "./check-hidden-starts.mjs";
import { readSource, testFile, trackedFiles } from "./repo-check.mjs";

const check = (source) => hiddenStartHits("server/fixture.ts", source);

describe("hidden process start gate", () => {
  it.each([
    'import { spawn } from "node:child_process"; spawn("git", ["status"]);',
    'import { execFile } from "child_process"; execFile("git", ["status"], { timeout: 1000 }, () => {});',
    'import { spawn as start } from "node:child_process"; start("git", [], { stdio: "ignore" });',
    'import { spawnSync, execSync } from "node:child_process"; spawnSync("git", [], { windowsHide: true }); execSync("git status");',
    'import childProcess from "node:child_process"; childProcess.fork("worker.mjs");',
    'import * as cp from "node:child_process"; cp.exec("git status");',
    'const { execFileSync } = require("node:child_process"); execFileSync("git", ["status"], { encoding: "utf8" });',
    'require("node:child_process").spawn("git", [], options);',
    'import { spawn } from "node:child_process"; spawn("git", [], { windowsHide: false });',
    'import { spawn } from "node:child_process"; spawn("node", ["-e", "spawn(cmd, [], { windowsHide: true })"]);',
    'import { spawn } from "node:child_process"; spawn("git", [], { env: { MESSAGE: "windowsHide: true" } });',
    'import { spawn } from "node:child_process"; spawn("git", [], { /* windowsHide: true */ });',
    'import { spawn } from "node:child_process"; spawn("git", [], { env: { windowsHide: true } });',
    'import { execFile } from "node:child_process"; import { promisify } from "node:util"; const check = promisify(execFile); check("node", ["--check", "a.js"]);',
  ])("rejects a start without the hidden flag: %s", (source) => {
    expect(check(source)).toHaveLength(1);
  });

  it.each([
    'import { spawn } from "node:child_process"; spawn("git", ["status"], { windowsHide: true });',
    'import { execFile } from "node:child_process"; execFile("git", [], { ...options, windowsHide: true }, done);',
    'import { spawn } from "node:child_process"; spawn("git", [], { ...(win ? { windowsHide: true } : { detached: true }) });',
    'const cp = require("child_process"); cp.spawnSync("git", [], { encoding: "utf8", windowsHide: true });',
    'import { spawn } from "node:child_process"; spawn("git", [], { windowsHide: true } as SpawnOptions);',
    'import { spawn } from "node:child_process"; spawn("git", [], { windowsHide: true } satisfies SpawnOptions);',
    'import { spawn } from "node:child_process"; spawn("git", [], win ? { windowsHide: true } : { windowsHide: true, detached: true });',
    'import { spawn } from "node:child_process"; spawn("git", [], Object.assign({}, options, { windowsHide: true }));',
    'import { spawn } from "node:child_process"; spawn("git", [], ({ windowsHide: true }));',
    'import { execFile } from "node:child_process"; import { promisify } from "node:util"; const run = promisify(execFile); run("git", [], { windowsHide: true });',
  ])("accepts a hidden start: %s", (source) => {
    expect(check(source)).toEqual([]);
  });

  it("ignores type imports, other modules and local functions with the same names", () => {
    expect(check('import type { ChildProcess } from "node:child_process"; import { spawn } from "node-pty"; spawn("pwsh", []); const exec = (s) => s; exec("x"); /re/.exec("x"); db.exec("select 1");')).toEqual([]);
  });

  it("checks generated CLI scripts and reports each start on its original line", () => {
    const text = [
      'const script = `const { spawnSync } = require("node:child_process");',
      'spawnSync(process.execPath, [${JSON.stringify(cli)}]);',
      'spawnSync(process.execPath, [], { windowsHide: true });`;',
      'const other = "require(\'child_process\').spawn(process.execPath)";',
    ].join("\n");
    expect(hiddenStartHits("server/fixture.test.ts", text).map((hit) => hit.line)).toEqual([2, 4]);
  });

  it("checks promisified process starts", () => {
    expect(check('import { execFile } from "node:child_process"; promisify(execFile)("node", []);')).toHaveLength(1);
  });

  it("keeps PowerShell fixture launches hidden", () => {
    for (const file of trackedFiles(testFile)) {
      const text = readSource(file);
      for (const [, target] of text.matchAll(/\[System\.Diagnostics\.Process\]::Start\((\$\w+)\)/gi)) {
        expect.soft(text.includes(`${target}.CreateNoWindow = $true`), `${file}: ${target}.CreateNoWindow`).toBe(true);
      }
    }
  });

  it("fails the gate for a new file and for an extra start in an allowlisted file", () => {
    const start = 'import { execFile } from "node:child_process"; execFile("sh", []);';
    expect(checkHiddenStarts(["server/fixture.ts"], () => start)).toHaveLength(1);
    expect(checkHiddenStarts(["server/env-path.ts"], () => start)).toEqual([]);
    expect(checkHiddenStarts(["server/env-path.ts"], () => `${start} execFile("sh", []);`)).toHaveLength(1);
  });

  it("fails the gate when an allowlisted file has fewer starts than its entry permits", () => {
    expect(checkHiddenStarts(["server/env-path.ts"], () => "")).toEqual(["server/env-path.ts: the allow-list permits 1 unhidden starts but the file has 0; lower its count"]);
  });

  it("accepts the repository with only its explicit base exceptions", () => {
    expect(checkHiddenStarts()).toEqual([]);
  });
});
