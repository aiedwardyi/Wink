import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR, ensureDirs } from "./config.ts";
import { sweepSide } from "./side-chat.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const LEDGER = join(DATA_DIR, "side-chat", "live.json");
const ledger = () => (existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, "utf8")) : []);

let scratch: string;
beforeEach(() => {
  ensureDirs();
  rmSync(LEDGER, { force: true });
  scratch = mkdtempSync(join(tmpdir(), "omb-side-chat-"));
});
afterEach(async () => {
  rmSync(LEDGER, { force: true });
  await removeTempDir(scratch);
});

describe("sweepSide", () => {
  it("cleans dead forks and keeps live ones", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid!;
    const config = join(scratch, "cfg");
    const logs = join(scratch, "logs");
    mkdirSync(join(config, "sessions"), { recursive: true });
    mkdirSync(join(logs, "mcp-logs-ogb"), { recursive: true });
    const deadTemp = mkdtempSync(join(scratch, "dead-"));
    const liveTemp = mkdtempSync(join(scratch, "live-"));
    writeFileSync(join(config, "sessions", `${dead}.json`), JSON.stringify({ pid: dead, sessionId: "fork-dead" }));
    writeFileSync(join(config, "sessions", `${dead}.abc.key`), "k");
    writeFileSync(join(config, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid }));
    writeFileSync(join(logs, "mcp-logs-ogb", "a.jsonl"), JSON.stringify({ sessionId: "fork-dead" }) + "\n");
    writeFileSync(join(logs, "mcp-logs-ogb", "b.jsonl"), JSON.stringify({ sessionId: "main" }) + "\n");
    mkdirSync(dirname(LEDGER), { recursive: true });
    writeFileSync(LEDGER, JSON.stringify([
      { pid: dead, procStart: Date.now() - 60_000, forkSessionId: "fork-dead", configDir: config, mcpLogDir: logs, cwd: scratch, tempDir: deadTemp },
      { pid: process.pid, procStart: Date.now(), cwd: scratch, tempDir: liveTemp },
    ]));
    sweepSide();
    expect(existsSync(deadTemp)).toBe(false);
    expect(existsSync(join(config, "sessions", `${dead}.json`))).toBe(false);
    expect(existsSync(join(config, "sessions", `${dead}.abc.key`))).toBe(false);
    expect(existsSync(join(config, "sessions", `${process.pid}.json`))).toBe(true);
    expect(existsSync(join(logs, "mcp-logs-ogb", "a.jsonl"))).toBe(false);
    expect(existsSync(join(logs, "mcp-logs-ogb", "b.jsonl"))).toBe(true);
    expect(existsSync(liveTemp)).toBe(true);
    expect(ledger()).toEqual([expect.objectContaining({ pid: process.pid })]);
  });
});

