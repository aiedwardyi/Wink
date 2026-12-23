// An AI update runs in the background: work already running on that AI keeps its version,
// and new launches by name get the new one.
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { findCliCandidates, resetPathCacheForTests } from "./env-path.ts";
import { ProviderUpdates } from "./provider-updates.ts";
import { fakeEngineInstall, type FakeKind } from "./testing/fake-engine-install.ts";
import { testHome } from "./testing/test-home.ts";
import { createWarmPool } from "./drivers/warm-pool.ts";

const running: ChildProcess[] = [];

afterEach(() => {
  for (const child of running.splice(0)) child.kill();
  vi.unstubAllEnvs();
  resetPathCacheForTests();
});

const alive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

function setup(kind: FakeKind) {
  const home = join(testHome(), `engine-bg-${kind}-${Date.now()}`);
  const engine = fakeEngineInstall(kind, home, "1.0.0");
  vi.stubEnv("PATH", engine.bin + delimiter + process.env.PATH);
  resetPathCacheForTests();
  const release = vi.fn();
  const deps = {
    nativeMuse: () => true, latest: async () => "2.0.0", probe: async () => engine.version(),
    hold: vi.fn(() => release), install: async () => engine.install("2.0.0"),
  };
  const updates = new ProviderUpdates(deps);
  const row = {
    driverKind: kind, cliDefault: engine.cli, snapshot: { state: "available", version: "1.0.0" },
    install: { command: { win32: "fake", darwin: "fake", linux: "fake" } },
  };
  return { engine, updates, row, release };
}

it.each<FakeKind>(["codex", "claudeAgent", "museAgent", "grokAgent", "antigravityAgent"])(
  "%s updates while its work runs and starts new work on the new version",
  async (kind) => {
    const f = setup(kind);
    const account = readFileSync(f.engine.account, "utf8");
    const old = f.engine.run();
    running.push(old);
    await new Promise<void>((resolve, reject) => { old.once("spawn", resolve); old.once("error", reject); });

    expect(await f.updates.check(f.row, true)).toMatchObject({ status: "updated", installed: "2.0.0" });
    expect(f.release).toHaveBeenCalledOnce();

    // The running work is not stopped, restarted or swapped.
    expect(alive(old)).toBe(true);
    // A new launch by name, from Wink or from a worker pane's shell, gets the new version.
    expect(findCliCandidates(f.engine.cli)[0]?.startsWith(f.engine.bin)).toBe(true);
    expect(f.engine.version()).toBe("2.0.0");
    const next = f.engine.run();
    running.push(next);
    await new Promise<void>((resolve, reject) => { next.once("spawn", resolve); next.once("error", reject); });

    // The new version, the launcher and the sign-in come through.
    expect(f.engine.version()).toBe("2.0.0");
    expect(alive(next)).toBe(true);
    expect(readFileSync(f.engine.account, "utf8")).toBe(account);
  },
);

it("lets the turn a warm child is serving finish and starts the next reply on a fresh child", () => {
  const pool = createWarmPool({ totalmem: () => 64 * 1024 ** 3, freemem: () => 32 * 1024 ** 3, cpus: () => 16 });
  const key = { engine: "codex", instanceId: "codex", threadId: "t1" };
  const captured = { generation: 0, incarnation: "a", identity: "x" };
  const lease = pool.reserve(key, "fp", captured, "kept");
  if (lease === "busy" || lease === "denied") throw new Error(lease);
  const close = vi.fn(async () => {});
  lease.attach({ session: { kind: "fresh" }, alive: () => true, close });
  lease.ready();
  expect(pool.take(key, "fp", captured, null)).toEqual({ hit: lease });
  // The update starts while the child serves a turn.
  const release = pool.update("codex", "CLI update");
  expect(close).not.toHaveBeenCalled();
  release();
  // When the turn ends the old child is not kept for the next reply.
  expect(pool.offer(lease)).toBe(false);
  expect(close).toHaveBeenCalledOnce();
  expect(pool.take(key, "fp", captured, null)).toBe("miss");
});
