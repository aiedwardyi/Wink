// PROBE-2216: two Gemini chats each hold a standby (the pool's two slots for the engine). A follow-up turn in the
// newer chat runs on its own standby; when it ends, its next standby must take over that same slot. The other chat's
// standby, which a send there would use, has to survive.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { recordEvents } from "../testing/events.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { IDLE_TTL_MS, warmPool } from "./warm-pool.ts";

// the same roomy pool the driver suite runs on, so the engine cap of two is the only limit; the test runs its idle sweep
const clock = vi.hoisted(() => ({ skew: 0, sweep: undefined as (() => void) | undefined }));
vi.mock("./warm-pool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./warm-pool.ts")>();
  const warmPool = actual.createWarmPool({
    totalmem: () => 32 * 1024 ** 3,
    freemem: () => 16 * 1024 ** 3,
    cpus: () => 16,
    now: () => Date.now() + clock.skew,
    timers: { setInterval: (fn) => { clock.sweep = fn; return 1; }, clearInterval: () => { clock.sweep = undefined; } },
  });
  return { ...actual, warmPool };
});

void DATA_DIR;
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-agy-cli.ts");
const FORWARD = fileURLToPath(new URL("../../test/fixtures/windows/forward.cjs", import.meta.url));

const botIntegrations = (bot: string) => ({
  agents: {
    command: process.execPath,
    args: [SPAWNED_PROXIES.agents],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      OMB_HARNESS_URL: "http://127.0.0.1:9",
      OMB_BOT_ID: bot,
      OMB_THREAD_ID: `t-${bot}`,
      OMB_COMMS_TOKEN: "comms-tok",
      OMB_TURN_DEPTH: "0",
    },
  },
  terminal: {
    command: process.execPath,
    args: [SPAWNED_PROXIES.terminal],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      OMB_TERMINAL_URL: "http://127.0.0.1:9",
      OMB_TERMINAL_TOKEN: `grant-${bot}`,
      OMB_BOT_ID: bot,
      OMB_HARNESS_URL: "http://127.0.0.1:9",
      OMB_COMMS_TOKEN: "comms-tok",
    },
  },
});

describe("standby agy hand-over between two chats", () => {
  let dir: string;
  let log: string;
  let dump: string;
  let cli: string;
  let instances: ProviderInstance[];
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Turn processes in start order: a standby is logged when it starts, before any prompt. */
  const spawns = (): Array<{ pid: number; argv: string[] }> =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];

  beforeEach(() => {
    ensureDirs();
    dir = mkdtempSync(join(tmpdir(), "omb-agy-probe-2216-"));
    log = join(dir, "spawns.ndjson");
    dump = join(dir, "dump.json");
    // agy 1.3.0 as the driver suite fakes it: turns run the scripted fake CLI, which writes `dump` when it serves a prompt
    const fake = join(dir, "fake-agy.cjs");
    writeFileSync(fake, `
if (process.argv.includes("--version")) { console.log("1.3.0"); process.exit(0); }
return require(${JSON.stringify(FORWARD)})(process.execPath, [${JSON.stringify(FAKE_CLI)}, ...process.argv.slice(2)], { FAKE_AGY_DUMP: ${JSON.stringify(dump)} });
`);
    cli = join(dir, "spawn-log.cjs");
    writeFileSync(cli, `
if (process.argv.includes("--input-format")) {
  require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + "\\n");
  process.env.WRAP_PID = String(process.pid);
}
require(${JSON.stringify(fake)});
`);
    instances = [];
  });

  afterEach(async () => {
    for (const instance of instances) await instance.dispose();
    // the suite's teardown deletes the chats' workspace folders, which a running agy still holds
    await vi.waitFor(() => expect(spawns().filter(({ pid }) => alive(pid))).toEqual([]), { timeout: 10_000 }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the other chat's standby when a chat's follow-up turn ends and its next standby takes the freed slot", async () => {
    const instance = await AntigravityDriver.create({
      instanceId: "agy-probe-2216",
      displayName: undefined,
      environment: { HOME: dir },
      enabled: true,
      config: { cli: `"${process.execPath}" "${cli}"`, fullAuto: true },
    });
    instances.push(instance);
    const integrations = botIntegrations("python");
    const open = (threadId: string) => instance.prepare?.(undefined, { threadId, fresh: { integrations } });

    // chat C is opened first, then chat A: each gets its standby, which fills the engine's two slots
    await open("t-probe-c");
    // Each child logs its own start. Wait for C so the log identifies the two processes in order.
    await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(1);
    await open("t-probe-a");
    await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(2);
    const [standbyC, standbyA] = spawns();

    // A's first turn runs on its standby; when it ends, A's next standby is started on its conversation
    const recorder = recordEvents(instance.adapter);
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-probe-a", integrations, text: "one" });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    } finally {
      recorder.stop();
    }
    expect(Number(JSON.parse(readFileSync(dump, "utf8")).env.WRAP_PID)).toBe(standbyA!.pid);
    await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(3);
    expect(spawns()[2]!.argv).toContain("--conversation");

    // a retired agy is gone within a beat of the pool closing it
    await vi.waitFor(() => expect(alive(standbyC!.pid)).toBe(false), { timeout: 1_500 }).catch(() => {});
    expect(alive(standbyC!.pid), "chat C's standby is still running after chat A's turn ended").toBe(true);
  });

  it("starts no third agy when a chat is reopened while idle cleanup closes both standbys", async () => {
    const instance = await AntigravityDriver.create({
      instanceId: "agy-probe-idle",
      displayName: undefined,
      environment: { HOME: dir },
      enabled: true,
      config: { cli: `"${process.execPath}" "${cli}"`, fullAuto: true },
    });
    instances.push(instance);
    const integrations = botIntegrations("python");
    const open = (threadId: string) => instance.prepare?.(undefined, { threadId, fresh: { integrations } });
    // an agy retired by the test before may still hold its slot until its exit lands
    await expect.poll(() => warmPool.stats().reserved, { timeout: 5_000 }).toBe(0);

    await open("t-idle-c");
    await open("t-idle-a");
    await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(2);

    // both standbys pass their idle time and the sweep starts closing them; chat A is opened again before they exit
    clock.skew += IDLE_TTL_MS;
    clock.sweep!();
    await open("t-idle-a");
    let most = 0;
    for (const end = Date.now() + 2_000; Date.now() < end; await new Promise((done) => setTimeout(done, 5))) {
      most = Math.max(most, spawns().filter(({ pid }) => alive(pid)).length);
    }
    expect(most, "live agy children at once").toBeLessThanOrEqual(2);
    expect(spawns()).toHaveLength(2);
  });
});
