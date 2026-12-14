import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

it("loads the Windows guard before Vitest resolves its config and forks workers", () => {
  for (const name of ["test:watch", "test:fragile", "broker:test"]) {
    expect.soft(scripts[name]).toMatch(/^node --require=\.\/scripts\/node-test-windows\.cjs /);
  }
});

it.runIf(process.platform === "win32")("hides Vitest's drive probe and worker before native spawn", () => {
  const dir = mkdtempSync(join(tmpdir(), "vitest launch "));
  try {
    const entry = join(dir, "vitest.mjs");
    writeFileSync(entry, `
      import { channel } from "node:diagnostics_channel";
      for (const file of ["cmd.exe", process.execPath]) {
        const child = { spawn(options) { if (!options.windowsHide) throw Error("unhidden " + file); } };
        channel("child_process").publish({ process: child });
        child.spawn({ file, args: [file], windowsHide: false });
      }
    `);
    const flags = scripts["test:watch"].split(" ").filter((arg) => arg.startsWith("--require="));
    const result = spawnSync(process.execPath, [...flags, entry], {
      windowsHide: true, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" },
    });
    expect(result.status, result.stderr).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses the windowless Node test launcher in every test and smoke group", () => {
  const groups = Object.entries(scripts).filter(([, command]) => /(?:^|\s)--test(?:\s|$)|\.node-test\.mjs/.test(command));
  expect(groups.length).toBeGreaterThan(0);
  const unsafe = groups.filter(([, command]) => !command.startsWith("node --test --require=./scripts/node-test-windows.cjs "));
  expect(unsafe.map(([name]) => name)).toEqual([]);
});

it("hides isolated test children before launch and reports a failing assertion", () => {
  const dir = mkdtempSync(join(tmpdir(), "node test "));
  try {
    const guard = join(dir, "guard.cjs");
    // Observe the runner before its preload, so a regression fails before any window can open.
    writeFileSync(guard, `
      require("node:diagnostics_channel").subscribe("child_process", ({ process: child }) => {
        const spawn = child.spawn;
        child.spawn = function (options) {
          if (process.platform === "win32" && !options.windowsHide) throw Error("unhidden test child");
          return spawn.call(this, options);
        };
      });
    `);
    const files = [true, false].map((pass) => {
      const file = join(dir, `case ${pass}.cjs`);
      writeFileSync(file, `
        const assert = require("node:assert/strict");
        require("node:test")("isolated " + process.pid, () => {
          assert.ok(!process.execArgv.includes("--require=./scripts/node-test-windows.cjs"));
          assert.equal(${pass}, true, "fixture assertion");
        });
      `);
      return file;
    });
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    const flags = scripts["test:server-boot-probe"].split(" ").filter((arg) => arg.startsWith("--"));
    const result = spawnSync(process.execPath, [
      `--require=${guard}`, ...flags, "--test-concurrency=2", "--test-reporter=tap", ...files,
    ], { env, windowsHide: true, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout, result.stderr).toContain("fixture assertion");
    expect(result.stdout).toContain("# pass 1");
    expect(result.stdout).toContain("# fail 1");
    const pids = [...result.stdout.matchAll(/ok \d+ - isolated (\d+)/g)].map((m) => m[1]);
    expect(new Set(pids).size).toBe(2);
    expect(pids).not.toContain(String(result.pid));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
