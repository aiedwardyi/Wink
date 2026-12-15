import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

it("uses the windowless Node test launcher in every test and smoke group", () => {
  const groups = Object.entries(scripts).filter(([, command]) => /(?:^|\s)--test(?:\s|$)|\.node-test\.mjs/.test(command));
  expect(groups.length).toBeGreaterThan(0);
  const unsafe = groups.filter(([, command]) => !command.startsWith("node scripts/hidden-runner.mjs --test --require=./scripts/node-test-windows.cjs "));
  expect(unsafe.map(([name]) => name)).toEqual([]);
});

it("hides isolated test children before launch and reports a failing assertion", () => {
  const dir = mkdtempSync(join(tmpdir(), "node test "));
  try {
    const guard = join(dir, "guard.cjs");
    const log = join(dir, "children.jsonl");
    // Observe the runner before its preload, so a regression fails before any window can open.
    writeFileSync(guard, `
      require("node:diagnostics_channel").subscribe("child_process", ({ process: child }) => {
        const spawn = child.spawn;
        child.spawn = function (options) {
          require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({
            file: require("node:path").basename(options.file), hidden: options.windowsHide,
            worker: !require("node:worker_threads").isMainThread,
          }) + "\\n");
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
    env.NODE_OPTIONS = '--require="' + guard.replaceAll("\\", "/") + '"';
    delete env.NODE_TEST_CONTEXT;
    const flags = scripts["test:server-boot-probe"].split(" ").slice(1, -1);
    const result = spawnSync(process.execPath, [
      ...flags, "--test-concurrency=2", "--test-reporter=tap", ...files,
    ], { env, windowsHide: true, encoding: "utf8", timeout: 15000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout, result.stderr).toContain("fixture assertion");
    expect(result.stdout).toContain("# pass 1");
    expect(result.stdout).toContain("# fail 1");
    const pids = [...result.stdout.matchAll(/ok \d+ - isolated (\d+)/g)].map((m) => m[1]);
    expect(new Set(pids).size).toBe(2);
    expect(pids).not.toContain(String(result.pid));
    if (process.platform === "win32") {
      const launches = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(launches.map(row => row.file.toLowerCase())).toEqual(["conhost.exe", "node.exe", "node.exe", "node.exe"]);
      expect(launches.every(row => row.hidden)).toBe(true);
      expect(launches.slice(0, 2).every(row => row.worker)).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
