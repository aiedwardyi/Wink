import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { terminalGroups } from "./terminal-tests.mjs";

it("runs every terminal file once and keeps the two slow suites apart", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const command = scripts["test:terminal"];
  const groups = terminalGroups(command);
  const { jobs } = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  expect(jobs["node-tests"].strategy.matrix.group.toSorted()).toEqual(Object.keys(groups).sort());
  expect(Object.values(groups).flat().sort()).toEqual(command.split(" ").slice(3).sort());
  expect(groups.cleanup).toEqual(["electron/pane-cleanup.node-test.mjs"]);
  expect(groups.sessions).toEqual(["electron/worker-session.node-test.mjs"]);
  expect(groups.terminal).toContain("electron/worker-host-adopt.node-test.mjs");
});

it("rejects a new command shape instead of dropping tests", () => {
  expect(() => terminalGroups("node --test --require=./scripts/node-test-windows.cjs electron/*.node-test.mjs")).toThrow(/test:terminal/);
  expect(() => terminalGroups("node --test electron/terminal-host.node-test.mjs")).toThrow(/test:terminal/);
});
