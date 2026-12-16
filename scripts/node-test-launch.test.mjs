import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { trackedFiles } from "./repo-check.mjs";

const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// Observe the runner before its preload, so a regression fails before any window can open.
const guardSource = `
  require("node:diagnostics_channel").subscribe("child_process", ({ process: child }) => {
    const spawn = child.spawn;
    child.spawn = function (options) {
      if (process.platform === "win32" && !options.windowsHide) throw Error("unhidden test child");
      return spawn.call(this, options);
    };
  });
`;

it("loads the Windows guard before Vitest resolves its config and forks workers", () => {
  for (const name of ["test:watch", "test:fragile", "broker:test"]) {
    expect.soft(scripts[name]).toMatch(/^node --require=\.\/scripts\/node-test-windows\.cjs /);
  }
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const shard = ci.split("\n").find((line) => line.includes("vitest.mjs run $files"));
  expect(shard).toContain("node --require=./scripts/node-test-windows.cjs ");
});

it("runs every node test file in one of the test scripts", () => {
  const commands = Object.values(scripts).join(" ").split(" ");
  const missing = trackedFiles(/\.node-test\.mjs$/).filter((file) => !commands.includes(file));
  expect(missing, "add it to a test script in package.json, or GitHub never runs it").toEqual([]);
});

it("forwards CLI fixture input, output and failure status through hidden pipes", () => {
  const script = `
    process.stdin.pipe(process.stdout);
    process.stderr.write(process.env.FIXTURE_MESSAGE);
    process.exitCode = 7;
  `;
  const result = spawnSync(process.execPath, ["-e", `${guardSource}
    require("./test/fixtures/windows/forward.cjs")(process.execPath, ["-e", process.argv[1]], { FIXTURE_MESSAGE: "diagnostic" });
  `, script], { windowsHide: true, input: "request", encoding: "utf8" });
  expect(result.status, result.stderr).toBe(7);
  expect(result.stdout).toBe("request");
  expect(result.stderr).toBe("diagnostic");
});

it("keeps the CLI fixture status when the child exits without reading its input", () => {
  const result = spawnSync(process.execPath, ["-e", `
    require("./test/fixtures/windows/forward.cjs")(process.execPath, ["-e", "process.exitCode = 7"]);
  `], { windowsHide: true, input: "x".repeat(4 << 20), encoding: "utf8" });
  expect(result.status, result.stderr).toBe(7);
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
    writeFileSync(guard, guardSource);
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

it("keeps the runner hook out of isolated tests from a linked folder or a spaced flag", () => {
  const dir = mkdtempSync(join(tmpdir(), "node test link "));
  try {
    const real = join(dir, "real");
    const link = join(dir, "link");
    mkdirSync(real);
    copyFileSync(new URL("./node-test-windows.cjs", import.meta.url), join(real, "node-test-windows.cjs"));
    symlinkSync(real, link, "junction");
    const file = join(real, "case.cjs");
    writeFileSync(file, `
      require("node:test")("isolated", () => {
        require("node:assert/strict").deepEqual(process.execArgv.filter((arg) => /node-test-windows|^-r$|^--require$/.test(arg)), []);
      });
    `);
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    for (const [cwd, flags] of [[dir, [`--require=${join(link, "node-test-windows.cjs")}`]], [real, ["-r", "./node-test-windows.cjs"]], [real, ["--require", "./node-test-windows.cjs"]]]) {
      const result = spawnSync(process.execPath, ["--test", ...flags, "--test-reporter=tap", file], { cwd, env, windowsHide: true, encoding: "utf8" });
      expect.soft(result.status, `${flags.join(" ")}\n${result.stdout}${result.stderr}`).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
