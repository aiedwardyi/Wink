// The registry's contract is forward/backward compatibility: a config
// written by a newer or differently-built app must load as an
// unavailable shadow, never crash the fleet. These tests pin that.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { removeTestData, testHome } from "../testing/test-home.ts";

import { findCliCandidates, refreshPathCache, resetPathCacheForTests } from "../env-path.ts";
import * as atomic from "../atomic.ts";
import * as procs from "../procs.ts";
import type { ProviderInstance, ProviderSnapshot } from "../contracts.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { ProviderRegistry } from "./registry.ts";
import { replaceBrowserOpener } from "../engine-login.ts";
import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import { MuseAgentDriver } from "../drivers/acp/muse.ts";
import { setWslGateForTests } from "../wsl-gate.ts";
import { createWarmPool, type Lease } from "../drivers/warm-pool.ts";

/** A fake driver whose snapshot() and refreshModels() stand in for CLI launches. */
function countingDriver() {
  const fake = makeFakeDriver();
  const originalCreate = fake.driver.create.bind(fake.driver);
  const counts = { snapshots: 0, refreshes: 0 };
  let gate: Promise<void> | null = null;
  fake.driver.create = async (input) => {
    const instance = await originalCreate(input);
    const snapshot = instance.snapshot;
    Object.assign(instance, {
      snapshot: async (opts?: { rescan?: boolean }) => {
        const probe = ++counts.snapshots;
        await gate;
        return { ...(await snapshot(opts)), version: `probe ${probe}` };
      },
      refreshModels: async () => { counts.refreshes += 1; },
    });
    return instance;
  };
  const hold = () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    return () => {
      gate = null;
      release();
    };
  };
  return { driver: fake.driver, counts, hold };
}

const versions = (rows: { instanceId: string; snapshot: { version?: string | null } }[]) =>
  Object.fromEntries(rows.map((row) => [row.instanceId, row.snapshot.version]));

const testPool = () => createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 });
const warmKey = (threadId: string) => ({ engine: "museAgent", instanceId: "a", threadId });
const warmCaptured = { generation: 0, incarnation: "muse-1", identity: "auth-hash" };
const warmChild = () => ({ session: { kind: "fresh" as const }, alive: () => true, close: vi.fn(async () => {}) });
const canReserve = (pool: ReturnType<typeof testPool>, threadId: string) => pool.reserve(warmKey(threadId), "fp", warmCaptured, "speculative") !== "denied";

/** A Muse-kind fake with a CLI, login and logout, wired to its own warm pool. */
async function warmRegistry(install: Record<string, unknown> = {}) {
  const fake = makeFakeDriver({ kind: "museAgent" });
  const pool = testPool();
  const registry = new ProviderRegistry([{
    ...fake.driver, defaultConfig: () => ({ cli: "fake" }),
    install: { login: { args: ["login"] }, logout: ["logout"], ...install },
  }], { warmPool: pool });
  await registry.load({ a: { driver: "museAgent" } });
  await registry.describe();
  return { fake, pool, registry };
}

function createLeaseRegistry() {
  const fake = makeFakeDriver({ kind: "museAgent" });
  const pool = testPool();
  const leases: Lease[] = [];
  const create = fake.driver.create.bind(fake.driver);
  fake.driver.create = async (input) => {
    const instance = await create(input);
    const incarnation = input.incarnation ?? "own";
    const lease = pool.reserve({ engine: "museAgent", instanceId: input.instanceId, threadId: `t-${leases.length}` }, "fp", { generation: 0, incarnation, identity: "auth-hash" }, "speculative");
    if (typeof lease === "string") throw new Error(lease);
    leases.push(lease);
    return instance;
  };
  return { registry: new ProviderRegistry([fake.driver], { warmPool: pool }), pool, leases };
}

const RETIRED_KINDS = ["grok", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "qwenAgent", "hermesAgent", "openai-compat", "piAgent", "minimax", "opencodeGo"];

describe("ProviderRegistry", () => {
  it("a driver gets the registry incarnation at create", async () => {
    const fake = makeFakeDriver();
    const create = vi.spyOn(fake.driver, "create");
    const registry = new ProviderRegistry([fake.driver]);
    try {
      await registry.load({ a: { driver: "fake" } });
      const created = create.mock.calls[0][0];
      expect(created.incarnation).toBe(registry.incarnation("a"));
    } finally { await registry.disposeAll(); }
  });

  it("a reload invalidates leases a driver reserved with its create incarnation", async () => {
    const { registry, pool, leases } = createLeaseRegistry();
    try {
      await registry.load({ a: { driver: "museAgent" } });
      const old = leases[0];
      expect(old.signal.aborted).toBe(false);
      await registry.load({ a: { driver: "museAgent" } });
      expect(leases).toHaveLength(2);
      expect(old.signal.aborted).toBe(true);
      expect(leases[1].captured.incarnation).toBe(registry.incarnation("a"));
      expect(leases[1].signal.aborted).toBe(false);
      expect(pool.stats().pending).toBe(1);
    } finally {
      await registry.disposeAll();
      await pool.closeAll("test", { final: true });
    }
  });

  it("parallel creates get distinct incarnations matching their own input", async () => {
    const fake = makeFakeDriver();
    const originalCreate = fake.driver.create.bind(fake.driver);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const create = vi.spyOn(fake.driver, "create").mockImplementation(async (input) => {
      if (input.instanceId === "a") await gate;
      order.push(input.instanceId);
      return originalCreate(input);
    });
    const registry = new ProviderRegistry([fake.driver]);
    try {
      const loading = registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
      expect(create).toHaveBeenCalledTimes(2);
      release();
      await loading;
      expect(order).toEqual(["b", "a"]);
      const inputs = create.mock.calls.map(([input]) => input);
      expect(new Set(inputs.map((input) => input.incarnation)).size).toBe(2);
      for (const input of inputs) {
        expect(input.incarnation).toBeTruthy();
        expect(input.incarnation).toBe(registry.incarnation(input.instanceId));
      }
    } finally {
      release();
      await registry.disposeAll();
    }
  });

  it("a failed create gets no incarnation", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    try {
      await registry.load({ a: { driver: "fake" } });
      expect(registry.incarnation("a")).toBeTruthy();
      vi.spyOn(fake.driver, "create").mockRejectedValueOnce(new Error("create failed"));
      await registry.load({ a: { driver: "fake" } });
      expect(registry.get("a")).toBeNull();
      expect(registry.incarnation("a")).toBeUndefined();
    } finally { await registry.disposeAll(); }
  });

  it("removing an instance invalidates its create incarnation's leases", async () => {
    const { registry, pool, leases } = createLeaseRegistry();
    try {
      await registry.load({ a: { driver: "museAgent" } });
      expect(leases[0].signal.aborted).toBe(false);
      const removed = registry.remove("a");
      expect(leases[0].signal.aborted).toBe(true);
      expect(registry.incarnation("a")).toBeUndefined();
      await removed?.dispose();
    } finally {
      await registry.disposeAll();
      await pool.closeAll("test", { final: true });
    }
  });

  it.each(["antigravityAgent", "claudeAgent", "codex", "museAgent"])("marks completed available auth probes for %s", async (kind) => {
    const fake = makeFakeDriver({ kind });
    const registry = new ProviderRegistry([fake.driver]);
    try {
      await registry.load({ a: { driver: kind } });
      let answer!: (snapshot: { state: "available" }) => void;
      registry.get("a")!.snapshot = () => new Promise((resolve) => { answer = resolve; });
      const pending = registry.describe();
      expect(registry.describeSaved()).toEqual([]);
      answer({ state: "available" });
      const rows = await pending;
      expect(rows[0].snapshot.authenticated).toBeUndefined();
      expect(rows[0].snapshot.authChecked).toBe(true);
      expect((await registry.describeCached())[0].snapshot).toEqual(rows[0].snapshot);
      expect(registry.describeSaved()[0].snapshot).toEqual(rows[0].snapshot);
      registry.get("a")!.snapshot = async () => ({ state: "unavailable" });
      expect((await registry.describe())[0].snapshot.authChecked).toBeUndefined();
    } finally { await registry.disposeAll(); }
  });

  it("checks again only the instances whose last check found no working, signed-in AI", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    const answers: Record<string, ProviderSnapshot> = {
      works: { state: "available", authenticated: true },
      silent: { state: "unavailable", reason: "Check timed out" },
      out: { state: "available", authenticated: false },
      free: { state: "available", authenticated: true, reason: "inactive_subscription" },
    };
    try {
      await registry.load(Object.fromEntries(Object.keys(answers).map((id) => [id, { driver: "fake" }])));
      const checked: string[] = [];
      for (const id of Object.keys(answers)) registry.get(id)!.snapshot = async (opts) => { checked.push(id + (opts?.refresh ? " fresh" : "")); return answers[id]!; };
      expect(registry.failed()).toEqual([]);
      await registry.describe();
      checked.length = 0;
      expect(registry.failed().map((entry) => entry.instanceId)).toEqual(["silent", "out", "free"]);
      answers.silent = answers.out = answers.free = answers.works!;
      const rows = await registry.describeFailed();
      expect(checked).toEqual(["silent fresh", "out fresh", "free fresh"]);
      expect(rows.map((row) => [row.instanceId, row.snapshot.state, row.snapshot.authenticated])).toEqual(Object.keys(answers).map((id) => [id, "available", true]));
      expect(registry.failed()).toEqual([]);
    } finally { await registry.disposeAll(); }
  });

  it("shares one save when several windows ask for the same first check", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const registry = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    const write = vi.spyOn(atomic, "writeCache");
    try {
      await registry.load({ a: { driver: "fake" } });
      await Promise.all(Array.from({ length: 8 }, () => registry.describeCached()));
      const path = join(cacheDir, "provider-probes.json");
      expect(write.mock.calls.filter(([file]) => file === path)).toHaveLength(1);
      expect(JSON.parse(readFileSync(path, "utf8"))).toHaveProperty("a");
    } finally {
      write.mockRestore();
      await registry.disposeAll();
      removeTestData(cacheDir);
    }
  });

  it("saves both startup caches without a synchronous file flush", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const registry = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    const write = vi.spyOn(atomic, "writeFileAtomic");
    try {
      await refreshPathCache(["probe-at-boot"]);
      await registry.load({ a: { driver: "fake" } });
      await registry.describe();
      expect(existsSync(join(cacheDir, "provider-probes.json"))).toBe(true);
      expect(write.mock.calls.map(([path]) => path).filter((path) => /(?:provider-probes|path-cache)\.json$/.test(path))).toEqual([]);
    } finally {
      write.mockRestore();
      await registry.disposeAll();
      removeTestData(cacheDir);
    }
  });

  it.each([true, false])("preserves cliMissing=%s in saved probes across restart", async (cliMissing) => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const configs = { a: { driver: "fake" } };
    const first = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    const next = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    try {
      await first.load(configs);
      first.get("a")!.snapshot = async () => ({ state: "unavailable", cliMissing });
      await first.describe();
      await next.load(configs);
      expect(next.describeSaved()[0].snapshot.cliMissing).toBe(cliMissing);
      expect(next.cliMissing("a")).toBe(cliMissing);
    } finally {
      await Promise.all([first.disposeAll(), next.disposeAll()]);
      removeTestData(cacheDir);
    }
  });


  it("preserves auth completion in saved probes across restart", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const configs = { a: { driver: "fake" } };
    const first = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    const next = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    try {
      await first.load(configs);
      first.get("a")!.snapshot = async () => ({ state: "available", authChecked: true });
      await first.describe();
      await next.load(configs);
      expect(next.describeSaved()[0].snapshot.authChecked).toBe(true);
      expect(next.describeSaved()[0].snapshot.authenticated).toBeUndefined();
    } finally {
      await Promise.all([first.disposeAll(), next.disposeAll()]);
      removeTestData(cacheDir);
    }
  });

  it("resolves Claude sign-in directly to auth login", () => {
    expect(BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent")?.install?.signInCommand).toBe("claude auth login");
  });

  it("resolves platform installs from the driver, ignoring configured commands", async () => {
    const fake = makeFakeDriver();
    const command = "official install";
    const registry = new ProviderRegistry([{ ...fake.driver, install: {
      command: { [process.platform]: command }, needsNode: true, signInCommand: "official login", login: { args: ["login"] },
    } }]);
    try {
      await registry.load({ a: { driver: "fake", config: { cli: "untrusted", command: "untrusted" } } });
      expect(registry.install("a")).toEqual({ driverKind: "fake", command, needsNode: true, signInCommand: "official login", login: true });
      expect(registry.install("missing")).toBeNull();
    } finally { await registry.disposeAll(); }
  });

  it.each(["darwin", "linux"] as const)("installs every built-in engine on a fresh %s without Node", (platform) => {
    for (const driver of BUILT_IN_DRIVERS) {
      expect(driver.install?.command?.[platform] ?? "", `${driver.driverKind}: a fresh Mac has no Node; use the engine's native installer`).not.toMatch(/(?:^|[\s;&|(])(?:npm|npx|node|pnpm|yarn)(?:\s|$)/);
    }
  });

  it("has no install when the platform has no driver command", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, install: { command: {} } }]);
    try {
      await registry.load({ a: { driver: "fake" } });
      expect(registry.install("a")).toBeNull();
    } finally { await registry.disposeAll(); }
  });

  it("rejects logout success while the refreshed engine remains authenticated", async () => {
    const fake = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }), install: { logout: ["logout"] } }]);
    try {
      await registry.load({ a: { driver: "museAgent", environment: { META_API_KEY: "review-meta" } } });
      registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: true });
      await registry.describe();
      vi.spyOn(registry.logins, "start").mockResolvedValue({});
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      expect(await registry.signOut("a")).toBe(false);
      expect(registry.describeSaved()[0].snapshot.authenticated).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it.each([
    ["claudeAgent", []], ["codex", ["GH_TOKEN"]], ["grokAgent", []], ["museAgent", ["META_API_KEY"]],
  ])("filters the %s login environment through its runtime policy", async (kind, allowed) => {
    const driver = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!;
    const registry = new ProviderRegistry([driver]);
    const credentials = { ANTHROPIC_API_KEY: "review-anthropic", OPENAI_API_KEY: "review-openai", META_API_KEY: "review-meta", OMB_COMMS_TOKEN: "review-comms", GH_TOKEN: "review-github", FUTURE_PROVIDER_SECRET: "review-future" };
    try {
      await registry.load({ a: { driver: kind, config: { cli: "missing-review-cli" }, environment: { ...credentials, CLAUDE_CONFIG_DIR: testHome(), CODEX_HOME: testHome() } } });
      const start = vi.spyOn(registry.logins, "start").mockResolvedValue({});
      await registry.startSignIn("a", false, "pc:");
      const env = start.mock.calls[0][3]!;
      expect(Object.fromEntries(Object.keys(credentials).filter((key) => env[key] !== undefined).map((key) => [key, env[key]])))
        .toEqual(Object.fromEntries(Object.entries(credentials).filter(([key]) => allowed.includes(key))));
      expect(env.CLAUDE_CONFIG_DIR).toBe(testHome());
      expect(env.CODEX_HOME).toBe(testHome());
    } finally { await registry.disposeAll(); }
  });

  it.each(["stall", "focus", "cancel"] as const)("bounds Claude verification while a refresh can join the same renewal (%s)", async (scenario) => {
    const dir = mkdtempSync(join(testHome(), "login-check-"));
    const script = join(dir, "login.cjs");
    writeFileSync(script, "process.exit(0)");
    const registry = new ProviderRegistry([BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent")!]);
    let answer!: Parameters<typeof procs.execCli>[3];
    try {
      await registry.load({ a: { driver: "claudeAgent", config: { cli: `"${process.execPath}" "${script}"` } } });
      await registry.startSignIn("a", false, "pc:", true);
      await registry.logins.wait("a");
      vi.useFakeTimers();
      const check = vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _opts, cb) => { answer = cb; });
      const settled = registry.settleSignIn("a", registry.logins.generation("a"));
      await vi.advanceTimersByTimeAsync(4500);
      const refresh = scenario === "stall" ? undefined : registry.describe({ refresh: true });
      if (scenario === "cancel") await registry.logins.cancel("a");
      await vi.advanceTimersByTimeAsync(1500);
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0][2].timeout).toBeUndefined();
      if (scenario !== "cancel") expect.soft((await registry.describeKnown())[0]).toMatchObject({ loginState: "complete", snapshot: { state: "available", authChecked: true } });
      await vi.advanceTimersByTimeAsync(250);
      answer(null, JSON.stringify({ loggedIn: true }));
      await settled;
      await vi.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(1);
      if (scenario === "focus") {
        expect((await refresh)![0]!.snapshot.authenticated).toBe(true);
        expect(registry.signedIn("a")).toBe(true);
      } else {
        expect((await refresh)?.[0]?.snapshot.authenticated).not.toBe(true);
        expect(registry.logins.state("a")).toBe(scenario === "cancel" ? "cancelled" : "complete");
        expect(registry.signedIn("a")).not.toBe(true);
      }
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await registry.disposeAll();
      removeTestData(dir);
    }
  });

  it("gates Claude login listeners while keeping cancellation scoped", async () => {
    const dir = mkdtempSync(join(testHome(), "login-instances-"));
    const script = join(dir, "cli.cjs");
    writeFileSync(script, `
      require('node:fs').writeFileSync(process.env.CLAUDE_CONFIG_DIR, 'started');
      process.stdout.write('https://auth.example/device\\nCode: ABCD-EFGH\\n');
      setInterval(() => {}, 1000);
    `);
    const fake = makeFakeDriver({ kind: "claudeAgent" });
    const registry = new ProviderRegistry([{ ...fake.driver,
      defaultConfig: () => ({ cli: `"${process.execPath}" "${script}"` }),
      install: { login: { args: ["login"], deviceArgs: ["login"] } },
    }]);
    const first = join(dir, "first");
    const second = join(dir, "second");
    try {
      await registry.load({
        a: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: first } },
        b: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: second } },
      });
      await registry.startSignIn("a", false, "pc:");
      await registry.startSignIn("b", false, "pc:");
      expect([existsSync(first), existsSync(second)]).toEqual([true, true]);
      const rows = await registry.describe();
      expect(rows.find((row) => row.instanceId === "a")?.loginState).toBe("cancelled");
      expect(rows.find((row) => row.instanceId === "b")?.loginState).toBe("pending");
      expect(rows.find((row) => row.instanceId === "b")).not.toHaveProperty("loginCapture");
      expect(registry.signInCapture("b", "pc:")).toEqual({ url: "https://auth.example/device", code: "ABCD-EFGH" });
      expect(registry.signInCapture("b", "phone:p1:")).toEqual({});
    } finally {
      await registry.disposeAll();
      removeTestData(dir);
    }
  });

  it.each(["replace", "remove"])("cancels and clears the login process tree on instance %s", async (action) => {
    const dir = mkdtempSync(join(testHome(), "login-replace-"));
    const script = join(dir, "cli.cjs");
    writeFileSync(script, `
      const fs = require('node:fs');
      const file = process.argv[2];
      const child = require('node:child_process').spawn(process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(file, JSON.stringify([process.pid, child.pid]));
      process.stdout.write('https://auth.example/device\\nCode: ABCD-EFGH\\n');
      setInterval(() => {}, 1000);
    `);
    const first = join(dir, "first");
    const second = join(dir, "second");
    const cli = (file: string) => `"${process.execPath}" "${script}" "${file}"`;
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, install: { login: { args: ["login"], deviceArgs: ["login"] } } }]);
    const alive = (pid: number) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    try {
      await registry.load({ a: { driver: "fake", config: { cli: cli(first) } } });
      await registry.startSignIn("a", false, "pc:");
      const pids: number[] = JSON.parse(readFileSync(first, "utf8"));
      const stopped = registry.logins.wait("a");
      expect(pids.map(alive)).toEqual([true, true]);
      if (action === "replace") await registry.load({ a: { driver: "fake", config: { cli: cli(second) } } });
      else registry.remove("a");
      await stopped;
      await expect.poll(() => pids.map(alive), { timeout: 5000 }).toEqual([false, false]);
      expect(registry.logins.state("a")).toBeUndefined();
      expect(registry.logins.capture("a")).toEqual({});
      if (action === "remove") await registry.load({ a: { driver: "fake", config: { cli: cli(second) } } });
      await registry.startSignIn("a", false, "pc:");
      expect(existsSync(second)).toBe(true);
      expect(registry.logins.state("a")).toBe("pending");
      expect(JSON.parse(readFileSync(second, "utf8"))[0]).not.toBe(pids[0]);
    } finally {
      await registry.disposeAll();
      removeTestData(dir);
    }
  });

  it.skipIf(process.platform !== "win32")("uses the resolved Muse CLI for login and logout", async () => {
    // Hide this PC's own Muse install: a native launcher on PATH or in LOCALAPPDATA wins before WSL.
    vi.stubEnv("LOCALAPPDATA", mkdtempSync(join(testHome(), "local-")));
    vi.stubEnv("PATH", testHome());
    vi.stubEnv("OMB_EXTRA_PATH", "");
    resetPathCacheForTests();
    const registry = new ProviderRegistry([BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "museAgent")!]);
    setWslGateForTests({ env: {}, listRunning: () => "test-distro" });
    vi.spyOn(procs, "execCli").mockImplementation((cli, _args, _opts, callback) => {
      callback(cli === "muse" ? new Error("missing") : null, cli === "muse" ? "" : "1.0.0");
    });
    try {
      await registry.load({ muse: { driver: "museAgent", config: { cli: "muse" }, environment: { META_API_KEY: "review-meta" } } });
      expect((await registry.get("muse")!.snapshot({ rescan: true })).state).toBe("available");
      const start = vi.spyOn(registry.logins, "start").mockResolvedValue({});
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      await registry.startSignIn("muse", false, "pc:");
      await registry.signOut("muse");
      expect(start.mock.calls.map((call) => [call[1], call[2]])).toEqual([
        ["wsl muse", ["login"]], ["wsl muse", ["logout"]],
      ]);
    } finally {
      await registry.disposeAll();
      setWslGateForTests(null);
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      resetPathCacheForTests();
    }
  });

  it.each([["codex", "wsl codex"], ["antigravityAgent", "wsl agy"]])("reads the models of %s in WSL only when asked to start it", async (kind, cli) => {
    const registry = new ProviderRegistry([BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!]);
    setWslGateForTests({ platform: "win32", env: {}, listRunning: () => "" });
    vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _opts, callback) => callback(new Error("fixture"), ""));
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => { throw new Error("fixture"); });
    try {
      await registry.load({ engine: { driver: kind, config: { cli } } });
      await registry.describe({ refresh: true });
      expect(spawn).not.toHaveBeenCalled();
      await registry.describe({ rescan: true });
      expect(spawn.mock.calls.map((call) => call[0])).toContain(cli);
    } finally {
      await registry.disposeAll();
      setWslGateForTests(null);
      vi.restoreAllMocks();
    }
  });

  it.each(["grokAgent", "museAgent", "claudeAgent", "codex"].flatMap((kind) => [false, true].map((lateSnapshot) => [kind, lateSnapshot] as const)))("keeps %s signed out when an older refresh finishes late (snapshot: %s)", async (kind, lateSnapshot) => {
    const fake = makeFakeDriver({ kind });
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }), install: { logout: ["logout"] } }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let authenticated = true;
    try {
      await registry.load({ engine: { driver: kind }, slow: { driver: kind } });
      const live = registry.get("engine")!;
      live.snapshot = async () => ({ state: "available", authenticated });
      await registry.describe();
      const snapshot = vi.fn(async () => ({ state: "available" as const, authenticated }));
      snapshot.mockImplementationOnce(async () => {
        const captured = authenticated;
        if (lateSnapshot) await gate;
        return { state: "available", authenticated: captured };
      });
      live.snapshot = snapshot;
      const slow = vi.fn(async () => { await gate; return { state: "available" as const }; });
      registry.get("slow")!.snapshot = slow;
      const refresh = registry.describe({ refresh: true });
      await vi.waitFor(() => { expect(snapshot).toHaveBeenCalledTimes(1); expect(slow).toHaveBeenCalledTimes(1); });
      vi.spyOn(registry.logins, "start").mockImplementation(async () => { authenticated = false; return {}; });
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      expect(await registry.signOut("engine")).toBe(true);
      release();
      expect((await refresh).find((row) => row.instanceId === "engine")!.snapshot.authenticated).toBe(false);
      expect(registry.describeSaved().find((row) => row.instanceId === "engine")!.snapshot.authenticated).toBe(false);
    } finally {
      release();
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it.each(["grokAgent", "museAgent", "claudeAgent", "codex"])("keeps %s signed out when the first probe finishes late", async (kind) => {
    const fake = makeFakeDriver({ kind });
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }), install: { logout: ["logout"] } }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let authenticated = true;
    try {
      await registry.load({ engine: { driver: kind } });
      const snapshot = vi.fn(async () => ({ state: "available" as const, authenticated }));
      snapshot.mockImplementationOnce(async () => {
        const captured = authenticated;
        await gate;
        return { state: "available", authenticated: captured };
      });
      registry.get("engine")!.snapshot = snapshot;
      const first = registry.describe();
      await vi.waitFor(() => { expect(snapshot).toHaveBeenCalledTimes(1); });
      expect(registry.describeSaved()).toEqual([]);
      vi.spyOn(registry.logins, "start").mockImplementation(async () => { authenticated = false; return {}; });
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      expect(await registry.signOut("engine")).toBe(true);
      release();
      expect((await first)[0].snapshot.authenticated).toBe(false);
      expect(registry.describeSaved()[0].snapshot.authenticated).toBe(false);
      expect((await registry.describeCached())[0].snapshot.authenticated).toBe(false);
    } finally {
      release();
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it("finishes sign-out after the instance is removed", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }), install: { logout: ["logout"] } }]);
    try {
      await registry.load({ a: { driver: "fake" } });
      await registry.describe();
      vi.spyOn(registry.logins, "start").mockImplementation(async () => { registry.remove("a"); return {}; });
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      await expect(registry.signOut("a")).resolves.toBe(true);
      expect(registry.describeSaved()).toEqual([]);
    } finally { await registry.disposeAll(); }
  });

  it("hides captured login details throughout sign-out", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }),
      install: { login: { args: ["login"], deviceArgs: ["login"] }, logout: ["logout"] },
    }]);
    let release!: () => void;
    try {
      await registry.load({ a: { driver: "fake" } });
      await registry.describe();
      vi.spyOn(registry.logins, "capture").mockReturnValue({ url: "https://auth.example/device", code: "ABCD-EFGH" });
      vi.spyOn(registry.logins, "cancel").mockImplementation(() => new Promise((resolve) => { release = resolve; }));
      vi.spyOn(registry.logins, "start").mockResolvedValue({});
      const logout = registry.signOut("a");
      const row = registry.describeSaved()[0];
      release();
      await logout;
      expect(row).not.toHaveProperty("loginCapture");
      expect(registry.signInCapture("a", "pc:")).toEqual({});
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it("connects and signs out through a fake CLI without persisting captured output", async () => {
    const dir = mkdtempSync(join(testHome(), "login-registry-"));
    const script = join(dir, "cli.cjs");
    const marker = join(dir, "signed-in");
    writeFileSync(script, `
      const fs = require('node:fs');
      const [marker, mode] = process.argv.slice(2);
      if (mode === 'login') {
        if (process.env.MUSE_LOGIN !== '0') process.exit(1);
        fs.writeFileSync(marker, 'yes');
        process.stderr.write('https://auth.example/device\\nCode: ABCD-EFGH\\n');
      } else if (mode === 'logout') {
        process.stdout.write('https://auth.example/device\\nCode: ABCD-EFGH\\n');
        setTimeout(() => fs.unlinkSync(marker), 100);
      }
      else process.exit(1);
    `);
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver,
      defaultConfig: () => ({ cli: `"${process.execPath}" "${script}" "${marker}"` }),
      install: { login: { args: ["login"], deviceArgs: ["login"], env: { MUSE_LOGIN: "0" } }, logout: ["logout"] },
    }], { cacheDir: dir });
    try {
      await registry.load({ a: { driver: "fake" } });
      registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: existsSync(marker) });
      await registry.describe();
      expect(await registry.startSignIn("a", true, "pc:")).toEqual({ url: "https://auth.example/device", code: "ABCD-EFGH" });
      await registry.logins.wait("a");
      await registry.settleSignIn("a", registry.logins.generation("a"));
      expect((await registry.describeCached())[0].snapshot.authenticated).toBe(true);
      const persisted = readFileSync(join(dir, "provider-probes.json"), "utf8");
      expect(persisted).not.toContain("auth.example");
      expect(persisted).not.toContain("ABCD-EFGH");
      expect(await registry.signOut("a")).toBe(true);
      expect((await registry.describeCached())[0].snapshot.authenticated).toBe(false);
    } finally {
      await registry.disposeAll();
      removeTestData(dir);
    }
  });

  it("opens Muse's sign-in link on this PC once, as the other engines' CLIs open theirs, and keeps the link and code shown", async () => {
    const dir = mkdtempSync(join(testHome(), "login-muse-open-"));
    const script = join(dir, "muse.cjs");
    // muse 1.4 `login` on a pipe prints its link and code and opens no browser (Wink's captured output).
    writeFileSync(script, `process.stderr.write(${JSON.stringify("Open this page to sign in:\n  https://auth.meta.com/oauth/device/?code=BBDN-DDKV\nconfirm this code matches:\n  BBDN-DDKV\n\nWaiting for approval…\n")});
      setInterval(() => {}, 1000);`);
    const opened = vi.fn();
    replaceBrowserOpener(opened);
    const registry = new ProviderRegistry([{ ...makeFakeDriver({ kind: "museAgent" }).driver,
      defaultConfig: () => ({ cli: `"${process.execPath}" "${script}"` }), install: MuseAgentDriver.install }], { cacheDir: dir });
    try {
      await registry.load({ muse: { driver: "museAgent" } });
      const shown = { url: "https://auth.meta.com/oauth/device/?code=BBDN-DDKV", code: "BBDN-DDKV" };
      expect(await registry.startSignIn("muse", false, "pc:")).toEqual(shown);
      expect(opened.mock.calls).toEqual([[shown.url]]);
      // Joining the waiting sign-in opens nothing more.
      expect(await registry.startSignIn("muse", false, "pc:")).toEqual(shown);
      // A phone's code sign-in never opens the PC's browser.
      expect(await registry.startSignIn("muse", true, "phone:x:")).toEqual(shown);
      expect(opened).toHaveBeenCalledOnce();
    } finally {
      replaceBrowserOpener(undefined);
      await registry.disposeAll();
      removeTestData(dir);
    }
  });

  it.each([
    ["claudeAgent", ["auth", "login"], ["auth", "login", "--claudeai"], ["auth", "logout"]],
    ["codex", ["login"], ["login", "--device-auth"], ["logout"]],
    ["grokAgent", ["login"], ["login", "--device-auth"], ["logout"]],
    ["museAgent", ["login"], ["login"], ["logout"]],
    ["antigravityAgent", ["login"], ["login", "--paste"], ["logout"]],
  ])("exposes fixed login and logout commands for %s", async (kind, args, deviceArgs, logout) => {
    const driver = BUILT_IN_DRIVERS.find((entry) => entry.driverKind === kind)!;
    const fake = makeFakeDriver({ kind: kind as string });
    const registry = new ProviderRegistry([{ ...fake.driver, install: driver.install }]);
    await registry.load({ engine: { driver: kind as string } });
    const [row] = await registry.describe();
    expect(row.install?.login?.args).toEqual(args);
    expect(row.install?.login?.deviceArgs).toEqual(deviceArgs);
    expect(row.install?.logout).toEqual(logout);
    if (kind === "museAgent") {
      expect(row.install?.login?.env).toEqual({ MUSE_LOGIN: "0" });
      expect(MuseAgentDriver.install).toEqual(row.install);
    }
    await registry.disposeAll();
  });

  it.each([
    ["claudeAgent", ["auth", "login"], ["auth", "login", "--claudeai"], "BROWSER", "true", true],
    ["antigravityAgent", ["login"], ["login", "--paste"], "SSH_CONNECTION", "127.0.0.1 50000 127.0.0.1 22", false],
  ])("signs %s in from a phone with a paste prompt and no PC browser, and on the PC as its CLI allows", async (kind, args, deviceArgs, key, value, desktopPaste) => {
    const driver = BUILT_IN_DRIVERS.find((entry) => entry.driverKind === kind)!;
    const registry = new ProviderRegistry([{ ...makeFakeDriver({ kind }).driver, install: driver.install, defaultConfig: () => ({ cli: "fake-cli" }) }]);
    await registry.load({ engine: { driver: kind } });
    const start = vi.spyOn(registry.logins, "start").mockResolvedValue({ url: "https://example.com/login", inputGeneration: 1 });
    await registry.startSignIn("engine", false, "pc:");
    await registry.startSignIn("engine", true, "pc:");
    const [desktop, phone] = start.mock.calls;
    const windowsGemini = kind === "antigravityAgent" && process.platform === "win32";
    expect([desktop[2], desktop[3]?.[key] === value, desktop[5]?.paste]).toEqual(windowsGemini ? [deviceArgs, true, true] : [args, false, desktopPaste]);
    if (windowsGemini) expect(desktop[5]).toMatchObject({ mode: "code", openLink: true });
    expect([phone[2], phone[3]?.[key], phone[5]?.paste]).toEqual([deviceArgs, value, true]);
    await registry.disposeAll();
  });

  it("runs only registered argv with the configured CLI and environment", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, install: {
      login: { args: ["login"], deviceArgs: ["device"], env: { MUSE_LOGIN: "0" }, authHosts: ["auth.example"] }, logout: ["logout"],
    }, defaultConfig: () => ({ cli: "default-cli" }) }]);
    await registry.load({ a: { driver: "fake", config: { cli: "custom-cli", login: { args: ["untrusted"] } }, environment: { TEST_ENV: "yes" } } });
    const start = vi.spyOn(registry.logins, "start").mockResolvedValue({ url: "https://example.com/login" });
    await registry.startSignIn("a", true, "pc:");
    expect(start).toHaveBeenCalledTimes(1);
    const [id, cli, args, env, hosts, options] = start.mock.calls[0];
    expect([id, cli, args, hosts, options]).toEqual(["a", "custom-cli", ["device"], ["auth.example"], { scope: "fake", account: undefined, logExit: true, paste: true, mode: "code", owner: "pc:", openLink: false }]);
    expect(env?.TEST_ENV).toBe("yes");
    expect(env?.MUSE_LOGIN).toBe("0");
    expect(await registry.startSignIn("missing", false, "pc:")).toBeNull();
    await registry.disposeAll();
  });

  it("checks auth once when a sign-in ends, never on reads while it waits, and refreshes no models", async () => {
    const fake = countingDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });
    await registry.describe();
    const refreshes = fake.counts.refreshes;
    registry.get("a")!.snapshot = vi.fn(async () => ({ state: "available" as const, authenticated: true }));
    registry.logins.waitExternal("a");
    for (let poll = 0; poll < 10; poll++) {
      await registry.describeCached();
      await registry.describeKnown();
    }
    expect(registry.get("a")!.snapshot).not.toHaveBeenCalled();
    await registry.settleSignIn("a", registry.logins.generation("a")!);
    expect(registry.get("a")!.snapshot).toHaveBeenCalledTimes(1);
    expect((await registry.describeCached())[0].snapshot.authenticated).toBe(true);
    expect(fake.counts.refreshes).toBe(refreshes);
    await registry.disposeAll();
  });

  it("starts a desktop Muse sign-in as the code flow it is, so another device can answer it", async () => {
    const muse = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "museAgent")!;
    const fake = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }), install: muse.install }]);
    try {
      await registry.load({ muse: { driver: "museAgent" } });
      const start = vi.spyOn(registry.logins, "start").mockResolvedValue({ url: "https://auth.example/muse", code: "ABCD-EFGH" });
      await registry.startSignIn("muse", false, "pc:");
      expect(start.mock.calls[0][5]).toMatchObject({ mode: "code" });
    } finally { await registry.disposeAll(); vi.restoreAllMocks(); }
  });

  it("never relays a Claude paste-back code", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }), install: { login: { args: ["auth", "login"] } } }]);
    await registry.load({ a: { driver: "fake" } });
    vi.spyOn(registry.logins, "start").mockResolvedValue({ url: "https://example.com/login", code: "ABCD-EFGH" });
    expect(await registry.startSignIn("a", false, "pc:")).toEqual({ url: "https://example.com/login" });
    expect(await registry.startSignIn("a", true, "pc:")).toBeNull();
    await registry.disposeAll();
  });

  it("retains managed Claude paste-back input for start and its starter's read", async () => {
    const fake = makeFakeDriver({ kind: "claudeAgent" });
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }),
      install: { login: { args: ["auth", "login"] } },
      create: async (input) => ({ ...await fake.driver.create(input), account: input.account }),
    }]);
    try {
      await registry.load({ added: { driver: "claudeAgent", account: { id: "added", of: "claude", home: testHome(), generation: 1 } } });
      const capture = { url: "https://claude.com/cai/oauth/authorize?code=true", inputGeneration: 7 };
      vi.spyOn(registry.logins, "start").mockResolvedValue({ ...capture, code: "ABCD-EFGH" });
      vi.spyOn(registry.logins, "captureFor").mockReturnValue({ ...capture, code: "ABCD-EFGH" });
      expect(await registry.startSignIn("added", false, "pc:")).toEqual(capture);
      expect(registry.signInCapture("added", "pc:")).toEqual(capture);
      expect((await registry.describeCached())[0]).not.toHaveProperty("loginCapture");
    } finally { await registry.disposeAll(); vi.restoreAllMocks(); }
  });

  it("discards an old auth probe after a login is replaced", async () => {
    const fake = countingDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });
    registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: false });
    await registry.describe();
    registry.logins.waitExternal("a");
    let release!: () => void;
    registry.get("a")!.snapshot = () => new Promise((resolve) => { release = () => resolve({ state: "available", authenticated: true }); });
    const refresh = registry.settleSignIn("a", registry.logins.generation("a")!);
    await registry.logins.cancel("a");
    registry.logins.waitExternal("a");
    release();
    await refresh;
    expect(registry.logins.state("a")).toBe("pending");
    expect(registry.describeSaved()[0].snapshot.authenticated).toBe(false);
    await registry.disposeAll();
  });

  it("cancels login before fixed logout and excludes competing starts", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake-cli" }), install: { login: { args: ["login"] }, logout: ["logout"] } }]);
    await registry.load({ a: { driver: "fake" } });
    await registry.describe();
    registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: false });
    const cancel = vi.spyOn(registry.logins, "cancel").mockResolvedValue();
    let finish!: () => void;
    const start = vi.spyOn(registry.logins, "start").mockImplementation(() => new Promise((resolve) => { finish = () => resolve({}); }));
    vi.spyOn(registry.logins, "state").mockReturnValue("complete");
    const logout = registry.signOut("a");
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect(cancel).toHaveBeenCalledWith("a");
    expect(start).toHaveBeenCalledWith("a", "fake-cli", ["logout"], expect.any(Object), [], { scope: "fake", account: undefined, mode: "sign-out" });
    expect(await registry.startSignIn("a", false, "pc:")).toBeNull();
    // A second press while the first runs (another client, a reload, a retry) waits for it and gets its answer.
    const again = registry.signOut("a");
    finish();
    expect(await logout).toBe(true);
    expect(await again).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await registry.describeCached())[0].snapshot.authenticated).toBe(false);
    expect(await registry.signOut("missing")).toBeNull();
    await registry.disposeAll();
  });
  it("uses the current Codex provider destination even with a saved boot probe", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const configs = { a: { driver: "codex" } };
    try {
      for (const local of [true, false]) {
        const registry = new ProviderRegistry([makeFakeDriver({ kind: "codex" }).driver], { cacheDir });
        try {
          await registry.load(configs);
          const instance = registry.get("a")!;
          instance.models.providerLoopback = { llamacpp: local };
          const [row] = await registry.describeCached();
          expect(row.models.providerLoopback).toEqual({ llamacpp: local });
        } finally {
          await registry.disposeAll();
        }
      }
    } finally {
      removeTestData(cacheDir);
    }
  });

  it("answers from the persisted boot probe while its replacement is pending", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const configs = { a: { driver: "fake" } };
    const first = countingDriver();
    const previous = new ProviderRegistry([first.driver], { cacheDir });
    await previous.load(configs);
    Object.assign(previous.get("a")!, { models: { default: "discovered", options: [{ id: "discovered", label: "Discovered" }] } });
    previous.get("a")!.snapshot = async () => ({ state: "available", authenticated: true, account: "me@example.com" });
    const saved = await previous.describe();
    await previous.disposeAll();

    const next = countingDriver();
    const registry = new ProviderRegistry([next.driver], { cacheDir });
    await registry.load(configs);
    const release = next.hold();
    const boot = registry.describe({ refresh: true });
    let cached: Awaited<ReturnType<typeof registry.describeCached>> | undefined;
    const read = registry.describeCached().then((rows) => { cached = rows; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(cached).toEqual(saved);
      expect(cached![0].models.default).toBe("discovered");
      expect(cached![0].snapshot.account).toBe("me@example.com");
    } finally {
      release();
      await Promise.all([boot, read]);
    }
    expect((await registry.describeCached())[0].models.default).toBe("fake-1");
    expect(next.counts.snapshots).toBe(1);

    registry.get("a")!.snapshot = async () => ({ state: "unavailable", reason: "removed since launch" });
    await registry.describe({ refresh: true });
    expect((await registry.describeCached())[0].snapshot).toEqual({ state: "unavailable", reason: "removed since launch", authenticated: true });
    registry.get("a")!.snapshot = async () => ({ state: "available", version: "newly installed" });
    await registry.describe({ refresh: true });
    expect((await registry.describeCached())[0].snapshot.version).toBe("newly installed");
    await registry.disposeAll();

    const changed = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    await changed.load({ a: { driver: "fake", config: { changed: true } } });
    expect((await changed.describeCached())[0].snapshot.version).toBe("0.0.0-fake");
    await changed.disposeAll();
    writeFileSync(join(cacheDir, "provider-probes.json"), "{broken");
    const recovered = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
    await recovered.load(configs);
    expect((await recovered.describeCached())[0].snapshot.version).toBe("0.0.0-fake");
    await recovered.disposeAll();
  });

  it("discards a cached missing flag from probe revision 2", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const { driver } = makeFakeDriver();
    const registry = new ProviderRegistry([driver], { cacheDir });
    try {
      const config = { driver: "fake" };
      const key = createHash("sha256").update(JSON.stringify([2, process.platform, config, driver.defaultConfig(), driver.models, null])).digest("hex");
      const snapshot = { state: "unavailable", reason: "`fake` CLI not found", cliMissing: true };
      writeFileSync(join(cacheDir, "provider-probes.json"), JSON.stringify({ a: { key, snapshot, cliCandidates: [], models: driver.models } }));
      await registry.load({ a: config });
      expect(registry.cliMissing("a")).toBe(false);
      expect(registry.describeSaved()).toEqual([]);
    } finally {
      await registry.disposeAll();
      removeTestData(cacheDir);
    }
  });

  it("reads saved probe rows without probing", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    try {
      const configs = { a: { driver: "fake" }, b: { driver: "fake" } };
      const previous = new ProviderRegistry([makeFakeDriver().driver], { cacheDir });
      await previous.load({ a: configs.a });
      previous.get("a")!.snapshot = async () => ({ state: "unavailable", reason: "signed out" });
      await previous.describe();
      await previous.disposeAll();

      const next = countingDriver();
      const registry = new ProviderRegistry([next.driver], { cacheDir });
      await registry.load(configs);
      expect(registry.describeSaved().map((row) => [row.instanceId, row.snapshot.state])).toEqual([["a", "unavailable"]]);
      expect(next.counts.snapshots).toBe(0);
      await registry.disposeAll();
    } finally {
      removeTestData(cacheDir);
    }
  });

  it("resolves sign-in only from the registered driver", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([{ ...fake.driver, install: { signInCommand: "official login" } }]);
    await registry.load({ a: { driver: "fake", config: { signInCommand: "untrusted", cli: "untrusted" } } });
    expect(registry.signIn("a")).toEqual({ driverKind: "fake", command: "official login" });
    expect(registry.signIn("official login")).toBeNull();
    expect(registry.signIn("missing")).toBeNull();
  });

  it("creates live instances for known drivers", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake", displayName: "Bot A" } });

    const live = registry.get("a");
    expect(live).not.toBeNull();
    expect(live!.driverKind).toBe("fake");
    expect(live!.displayName).toBe("Bot A");
    expect(registry.instances()).toHaveLength(1);
  });

  it("creates independent instances concurrently", async () => {
    const fake = makeFakeDriver();
    const originalCreate = fake.driver.create.bind(fake.driver);
    let active = 0;
    let peak = 0;
    const gate = new Promise((resolve) => setTimeout(resolve, 25));
    fake.driver.create = async (input) => {
      active += 1;
      peak = Math.max(peak, active);
      await gate;
      active -= 1;
      return originalCreate(input);
    };
    const registry = new ProviderRegistry([fake.driver]);

    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });

    expect(peak).toBe(2);
    expect(registry.instances()).toHaveLength(2);
  });

  it("avoids duplicate model discovery until the refresh window expires", async () => {
    const fake = makeFakeDriver();
    const originalCreate = fake.driver.create.bind(fake.driver);
    let refreshes = 0;
    let now = 1_000;
    fake.driver.create = async (input) => {
      const instance = await originalCreate(input);
      const refreshModels = async () => { refreshes += 1; };
      await refreshModels();
      Object.assign(instance, { refreshModels });
      return instance;
    };
    const registry = new ProviderRegistry([fake.driver], { now: () => now, modelRefreshTtlMs: 100 });

    await registry.load({ a: { driver: "fake" } });
    expect(refreshes).toBe(1);

    await registry.describe();
    expect(refreshes).toBe(1);

    now += 101;
    await registry.describe();
    expect(refreshes).toBe(2);
  });

  it("rediscovers models once a refresh repairs a stale cached CLI path", async () => {
    const cacheDir = mkdtempSync(join(testHome(), "probe-cache-"));
    const [moved, installed] = ["moved-bin-", "installed-bin-"].map((dir) => mkdtempSync(join(testHome(), dir)));
    const name = "stale-shim-cli";
    const shim = (dir: string) => join(dir, name + (process.platform === "win32" ? ".cmd" : ""));
    process.env.OMB_EXTRA_PATH = [moved, installed].join(delimiter);
    try {
      writeFileSync(shim(moved), "fixture");
      resetPathCacheForTests();
      await refreshPathCache([name]);
      rmSync(shim(moved));
      writeFileSync(shim(installed), "fixture");
      resetPathCacheForTests();
      const fake = makeFakeDriver();
      const originalCreate = fake.driver.create.bind(fake.driver);
      fake.driver.create = async (input) => {
        const instance = await originalCreate(input);
        const refreshModels = async () => {
          const found = existsSync(findCliCandidates(name)[0] ?? "");
          Object.assign(instance, {
            models: found ? { default: "real", options: [{ id: "real", label: "Real" }] } : fake.driver.models,
          });
        };
        await refreshModels();
        Object.assign(instance, { refreshModels });
        return instance;
      };
      const registry = new ProviderRegistry([fake.driver], { cacheDir });
      await registry.load({ a: { driver: "fake", config: { cli: name } } });
      expect(registry.get("a")!.models.default).toBe("fake-1");
      expect((await registry.describe({ refresh: true }))[0].models.default).toBe("real");
      expect((await registry.describeCached())[0].models.default).toBe("real");
      await registry.disposeAll();
    } finally {
      delete process.env.OMB_EXTRA_PATH;
      resetPathCacheForTests();
    }
  });

  it("coalesces concurrent model discovery refreshes", async () => {
    const fake = makeFakeDriver();
    const originalCreate = fake.driver.create.bind(fake.driver);
    let refreshes = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    fake.driver.create = async (input) => {
      const instance = await originalCreate(input);
      Object.assign(instance, {
        refreshModels: async () => {
          refreshes += 1;
          await gate;
        },
      });
      return instance;
    };
    let now = 1_000;
    const registry = new ProviderRegistry([fake.driver], { now: () => now, modelRefreshTtlMs: 100 });
    await registry.load({ a: { driver: "fake" } });
    now += 101;

    const descriptions = Promise.all([registry.describe(), registry.describe()]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(refreshes).toBe(1);
    release!();
    await descriptions;
  });

  it("waits for background model discovery before describing an instance", async () => {
    const fake = makeFakeDriver();
    const originalCreate = fake.driver.create.bind(fake.driver);
    let release!: () => void;
    let ready = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.driver.create = async (input) => {
      const instance = await originalCreate(input);
      Object.assign(instance, { modelsReady: gate.then(() => { ready = true; }) });
      return instance;
    };
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    let described = false;
    const description = registry.describe().finally(() => { described = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(ready).toBe(false);
    expect(described).toBe(false);
    release();
    await description;
    expect(ready).toBe(true);
    expect(described).toBe(true);
  });

  it("answers a cached describe from the last probe without probing or refreshing models", async () => {
    const { driver, counts } = countingDriver();
    let now = 1_000;
    const registry = new ProviderRegistry([driver], { now: () => now, modelRefreshTtlMs: 100 });
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
    await registry.describe();
    expect(counts).toEqual({ snapshots: 2, refreshes: 0 });

    now += 600_000;
    for (let i = 0; i < 3; i++) {
      expect(versions(await registry.describeCached())).toEqual({ a: "probe 1", b: "probe 2" });
    }
    expect(counts).toEqual({ snapshots: 2, refreshes: 0 });

    await registry.describe();
    expect(counts).toEqual({ snapshots: 4, refreshes: 2 });
  });

  it("waits on the boot probe instead of starting a second one", async () => {
    const { driver, counts, hold } = countingDriver();
    const registry = new ProviderRegistry([driver]);
    await registry.load({ a: { driver: "fake" } });
    const release = hold();
    const boot = registry.describe();
    const reads = Promise.all([registry.describeCached(), registry.describeCached()]);
    release();
    await boot;
    expect((await reads).map(versions)).toEqual([{ a: "probe 1" }, { a: "probe 1" }]);
    expect(counts.snapshots).toBe(1);
  });

  it("keeps answering from the last probe while a refresh is in flight", async () => {
    const { driver, hold } = countingDriver();
    const registry = new ProviderRegistry([driver]);
    await registry.load({ a: { driver: "fake" } });
    await registry.describe();
    const release = hold();
    const refresh = registry.describe();
    expect(versions(await registry.describeCached())).toEqual({ a: "probe 1" });
    release();
    expect(versions(await refresh)).toEqual({ a: "probe 2" });
    expect(versions(await registry.describeCached())).toEqual({ a: "probe 2" });
  });

  it("keeps the newest probe when an older one finishes after it", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });
    let release!: () => void;
    let calls = 0;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fake.created.get("a")!.instance.snapshot = async () => {
      if (++calls === 1) {
        await held;
        return { state: "unavailable", reason: "before install" };
      }
      return { state: "available", version: "after install" };
    };
    const older = registry.describe();
    expect((await registry.describe({ rescan: true }))[0].snapshot.state).toBe("available");
    release();
    await older;
    expect((await registry.describeCached())[0].snapshot.state).toBe("available");
  });

  it("clears the version cache on a rescan only", async () => {
    const clear = vi.spyOn(procs, "clearVersionCache");
    try {
      const { driver } = countingDriver();
      const registry = new ProviderRegistry([driver]);
      await registry.load({ a: { driver: "fake" } });
      await registry.describeCached();
      await registry.describe();
      await registry.describe({ refresh: true });
      expect(clear).not.toHaveBeenCalled();
      await registry.describe({ rescan: true });
      expect(clear).toHaveBeenCalledTimes(1);
    } finally {
      clear.mockRestore();
    }
  });

  it("probes only the instances a config change added or edited, and drops removed ones", async () => {
    const { driver, counts } = countingDriver();
    const registry = new ProviderRegistry([driver]);
    await registry.load({ a: { driver: "fake" } });
    await registry.describeCached();
    expect(counts.snapshots).toBe(1);

    await registry.load({ b: { driver: "fake" } });
    expect(versions(await registry.describeCached())).toEqual({ a: "probe 1", b: "probe 2" });
    await registry.load({ a: { driver: "fake", config: { cli: "edited" } } });
    const edited = await registry.describeCached();
    expect(versions(edited)).toEqual({ a: "probe 3", b: "probe 2" });
    expect(edited.find((row) => row.instanceId === "a")?.cli).toBe("edited");
    registry.remove("b");
    expect(versions(await registry.describeCached())).toEqual({ a: "probe 3" });
    expect(counts.snapshots).toBe(3);
  });

  it("uses defaultConfig when the entry has no config", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });
    // decodeConfig must NOT have been called — defaultConfig() is used verbatim
    expect(fake.decodedConfigs).toHaveLength(0);
    expect(registry.get("a")).not.toBeNull();
  });

  it("reports cli as overridden only when the raw config sets it", async () => {
    // Regression: override detection used to read the DECODED config, whose
    // cli field is always filled in with the driver default — every instance
    // then showed as "custom" though nothing was touched.
    const fake = makeFakeDriver();
    fake.driver.defaultConfig = () => ({ cli: "fakebin" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({
      untouched: { driver: "fake", config: { other: true } },
      overridden: { driver: "fake", config: { cli: "/opt/fake/custom-bin" } },
      bare: { driver: "fake" },
    });

    const described = Object.fromEntries((await registry.describe()).map((d) => [d.instanceId, d]));
    expect(described.untouched.cli).toBeUndefined();
    expect(described.bare.cli).toBeUndefined();
    expect(described.overridden.cli).toBe("/opt/fake/custom-bin");
    expect(described.untouched.cliDefault).toBe("fakebin");
    expect(described.untouched.access).toBe("subscription");
  });

  it("leaves a hidden engine out of every list until it shows itself or a bot runs on it", async () => {
    let hidden = true;
    let used = false;
    const fake = makeFakeDriver();
    const create = fake.driver.create.bind(fake.driver);
    fake.driver.create = async (input) => Object.assign(await create(input), { hidden: () => input.instanceId === "b" && hidden });
    const registry = new ProviderRegistry([fake.driver], { inUse: (id) => id === "b" && used });
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
    const listed = async () => [await registry.describe(), registry.describeSaved()].map((rows) => rows.map((row) => row.instanceId));
    expect(await listed()).toEqual([["a"], ["a"]]);
    used = true;
    expect(await listed()).toEqual([["a", "b"], ["a", "b"]]);
    used = false;
    hidden = false;
    expect(await listed()).toEqual([["a", "b"], ["a", "b"]]);
  });

  it("publishes custom-only access from driver metadata", async () => {
    const fake = makeFakeDriver();
    Object.assign(fake.driver.metadata, { access: "custom" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ local: { driver: "fake" } });
    const [described] = await registry.describe();
    expect(described.access).toBe("custom");
  });

  it("keeps an unknown driver as an unavailable shadow instead of failing", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ mystery: { driver: "from-the-future", displayName: "Tomorrow" } });

    expect(registry.get("mystery")).toBeNull();
    const [described] = await registry.describe();
    expect(described.snapshot.state).toBe("unavailable");
    expect(described.snapshot.reason).toContain("from-the-future");
    expect(described.displayName).toBe("Tomorrow");
    expect(described.models.options).toHaveLength(0);
  });

  it("registers only the kept engines", () => {
    expect(BUILT_IN_DRIVERS.map((driver) => driver.driverKind).sort()).toEqual([
      "antigravityAgent", "boxAgent", "claudeAgent", "codex", "glimmerAgent", "grokAgent", "museAgent",
    ]);
  });

  it.each(RETIRED_KINDS)("keeps a raw retired %s entry as an unavailable shadow", async (kind) => {
    const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
    try {
      await registry.load({ old: { driver: kind, displayName: "Old engine" } });
      expect(registry.get("old")).toBeNull();
      const [described] = await registry.describe();
      expect(described).toMatchObject({ driverKind: kind, displayName: "Old engine", snapshot: { state: "unavailable" } });
      expect(described.models.options).toHaveLength(0);
    } finally {
      await registry.disposeAll();
    }
  });

  it("labels a nameless retired shadow with its old engine name, a foreign one with its kind", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ gemini: { driver: "geminiAgent" }, mystery: { driver: "from-the-future" } });

    const rows = await registry.describe();
    expect(Object.fromEntries(rows.map((row) => [row.instanceId, row.displayName]))).toEqual({
      gemini: "Gemini API",
      mystery: "from-the-future",
    });
  });

  it("downgrades a config-decode failure to a shadow with the error as reason", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ broken: { driver: "fake", config: { bad: true } } });

    expect(registry.get("broken")).toBeNull();
    const [described] = await registry.describe();
    expect(described.snapshot).toMatchObject({ state: "unavailable", reason: "fake: bad config" });
  });

  it("downgrades a create() rejection to a shadow without touching siblings", async () => {
    const good = makeFakeDriver({ kind: "good" });
    const flaky = makeFakeDriver({ kind: "flaky", failCreate: "boom at create" });
    const registry = new ProviderRegistry([good.driver, flaky.driver]);
    await registry.load({
      g: { driver: "good" },
      f: { driver: "flaky" },
    });

    expect(registry.get("g")).not.toBeNull();
    expect(registry.get("f")).toBeNull();
    const described = await registry.describe();
    const f = described.find((d) => d.instanceId === "f")!;
    expect(f.snapshot).toMatchObject({ state: "unavailable", reason: "boom at create" });
  });

  it("describe() reports a snapshot() failure as unavailable rather than throwing", async () => {
    const fake = makeFakeDriver({ failSnapshot: "provider probe exploded" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.snapshot).toMatchObject({ state: "unavailable", reason: "provider probe exploded" });
  });

  it("forwards a live instance's declared effort levels in describe()", async () => {
    const fake = makeFakeDriver({ effortLevels: ["low", "high"] });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.capabilities.effortLevels).toEqual(["low", "high"]);
  });

  it("omits effortLevels from describe() when the driver declares none", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.capabilities.effortLevels).toBeUndefined();
  });

  it("says which instances can ask before an edit, keeping the chip for drivers that never say", async () => {
    const never = makeFakeDriver({ kind: "never-asks", askApproval: false });
    const silent = makeFakeDriver({ kind: "silent" });
    const registry = new ProviderRegistry([never.driver, silent.driver]);
    await registry.load({ a: { driver: "never-asks" }, b: { driver: "silent" } });

    const described = await registry.describe();
    expect(described.find((d) => d.instanceId === "a")?.capabilities.askApproval).toBe(false);
    expect(described.find((d) => d.instanceId === "b")?.capabilities.askApproval).toBe(true);
  });

  it("reports whether an instance supports isolated approval review", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    expect((await registry.describe())[0].capabilities.approvalReview).toBe(false);
    Object.assign(registry.get("a")!, { reviewPermission: async () => "ok" });
    expect((await registry.describe())[0].capabilities.approvalReview).toBe(true);
  });

  it("disposeAll disposes every live instance and empties the registry", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });

    await registry.disposeAll();
    expect(fake.disposed.sort()).toEqual(["a", "b"]);
    expect(registry.entries()).toHaveLength(0);
    expect(registry.get("a")).toBeNull();
  });

  it("sign-out blocks adoption before its confirmation", async () => {
    const { pool, registry } = await warmRegistry();
    try {
      const lease = pool.reserve(warmKey("t1"), "fp", warmCaptured, "speculative");
      if (typeof lease === "string") throw new Error(lease);
      lease.attach(warmChild());
      lease.ready();
      let confirm: (() => void) | undefined;
      vi.spyOn(registry.logins, "start").mockResolvedValue({});
      vi.spyOn(registry.logins, "wait").mockImplementation(() => new Promise<void>((resolve) => { confirm = resolve; }));
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: false });
      const signedOut = registry.signOut("a");
      expect(pool.take(warmKey("t1"), "fp", warmCaptured, undefined)).toBe("miss");
      expect(lease.signal.aborted).toBe(true);
      expect(canReserve(pool, "t2")).toBe(false);
      await vi.waitFor(() => expect(confirm).toBeDefined());
      expect(canReserve(pool, "t2")).toBe(false);
      confirm!();
      expect(await signedOut).toBe(true);
      expect(canReserve(pool, "t2")).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it("a failed logout keeps the barrier", async () => {
    const { pool, registry } = await warmRegistry();
    try {
      vi.spyOn(registry.logins, "start").mockResolvedValue({});
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: true });
      expect(await registry.signOut("a")).toBe(false);
      expect(canReserve(pool, "t1")).toBe(false);
      await registry.describeCached();
      expect(canReserve(pool, "t1")).toBe(false);
      await registry.describe();
      expect(canReserve(pool, "t1")).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it("startSignIn and settleSignIn raise the barrier", async () => {
    const { pool, registry } = await warmRegistry();
    try {
      const barrier = vi.spyOn(pool, "barrier");
      const start = vi.spyOn(registry.logins, "start").mockResolvedValue({});
      await registry.startSignIn("a", false, "pc:");
      expect(barrier).toHaveBeenCalledWith({ instanceId: "a" }, "sign-in");
      expect(barrier.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[0]);
      expect(canReserve(pool, "t1")).toBe(false);

      barrier.mockClear();
      registry.logins.waitExternal("a");
      registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: true });
      await registry.logins.cancel("a");
      await registry.settleSignIn("a", registry.logins.generation("a")!);
      expect(barrier.mock.calls).toEqual([
        [{ instanceId: "a" }, "refresh"],
        [{ instanceId: "a" }, "sign-in complete"],
      ]);
      expect(canReserve(pool, "t1")).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it("install raises the barrier before the command is handed out", async () => {
    const { pool, registry } = await warmRegistry({ command: { [process.platform]: "npm i -g fake" } });
    try {
      const barrier = vi.spyOn(pool, "barrier");
      expect(registry.install("a")?.command).toBe("npm i -g fake");
      expect(barrier).toHaveBeenCalledWith({ instanceId: "a" }, "install");
      expect(canReserve(pool, "t1")).toBe(false);
      await registry.describe();
      expect(canReserve(pool, "t1")).toBe(true);
      registry.invalidateAccount("a");
      expect(barrier).toHaveBeenLastCalledWith({ instanceId: "a" }, "account");
      expect(canReserve(pool, "t2")).toBe(false);
    } finally {
      await registry.disposeAll();
    }
  });

  it("closes the pool after disposeAll", async () => {
    const { fake, pool, registry } = await warmRegistry();
    const disposedAtClose: string[][] = [];
    const closeAll = vi.spyOn(pool, "closeAll").mockImplementation(async () => { disposedAtClose.push([...fake.disposed]); });
    await registry.disposeAll();
    expect(closeAll).toHaveBeenCalledWith("exit", { final: true });
    expect(disposedAtClose).toEqual([["a"]]);
  });

  it("a completed login refresh keeps a newer account barrier", async () => {
    const { pool, registry } = await warmRegistry();
    try {
      let probed: (() => void) | undefined;
      registry.logins.waitExternal("a");
      registry.get("a")!.snapshot = () => new Promise((resolve) => { probed = () => resolve({ state: "available", authenticated: true }); });
      await registry.logins.cancel("a");
      const refreshed = registry.settleSignIn("a", registry.logins.generation("a")!);
      await vi.waitFor(() => expect(probed).toBeDefined());
      registry.invalidateAccount("a");
      probed!();
      await refreshed;
      expect(canReserve(pool, "t1")).toBe(false);
      registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: true });
      await registry.describe();
      expect(canReserve(pool, "t1")).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it("a confirmed sign-out keeps a newer account barrier", async () => {
    const { pool, registry } = await warmRegistry();
    try {
      let confirm: (() => void) | undefined;
      vi.spyOn(registry.logins, "start").mockResolvedValue({});
      vi.spyOn(registry.logins, "wait").mockImplementation(() => new Promise<void>((resolve) => { confirm = resolve; }));
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      registry.get("a")!.snapshot = async () => ({ state: "available", authenticated: false });
      const signedOut = registry.signOut("a");
      await vi.waitFor(() => expect(confirm).toBeDefined());
      registry.invalidateAccount("a");
      confirm!();
      expect(await signedOut).toBe(true);
      expect(canReserve(pool, "t1")).toBe(false);
      await registry.describe();
      expect(canReserve(pool, "t1")).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });

  it("shows the sign-in a driver's turn reports in its row at once, both ways, with no check", async () => {
    const fake = makeFakeDriver();
    type Changed = Parameters<NonNullable<ProviderInstance["onSignInChanged"]>>[0];
    let changed: Changed | undefined;
    const create = fake.driver.create;
    fake.driver.create = async (input) => {
      const instance = await create(input);
      instance.onSignInChanged = (listener) => { changed = listener; return () => {}; };
      return instance;
    };
    const registry = new ProviderRegistry([fake.driver]);
    try {
      await registry.load({ a: { driver: "fake" } });
      let signedIn = true;
      const snapshot = vi.fn(async (): Promise<ProviderSnapshot> => signedIn ? { state: "available", authenticated: true, account: "ed@example.com" } : { state: "available", authenticated: false });
      registry.get("a")!.snapshot = snapshot;
      await registry.describe();
      const probed: string[] = [];
      registry.onProbed((id) => probed.push(id));
      const shown = async () => (await registry.describeKnown()).find((row) => row.instanceId === "a")!.snapshot;
      signedIn = false;
      changed!({ authenticated: false, account: undefined });
      expect(await shown()).toEqual(expect.objectContaining({ authenticated: false, account: undefined }));
      expect(registry.signedIn("a")).toBe(false);
      signedIn = true;
      changed!({ authenticated: true, account: "ed@example.com" });
      changed!({ authenticated: true, account: "ed@example.com" });
      expect(await shown()).toEqual(expect.objectContaining({ authenticated: true, account: "ed@example.com" }));
      expect(registry.signedIn("a")).toBe(true);
      expect(probed).toEqual(["a", "a"]);
      expect(snapshot).toHaveBeenCalledTimes(1);
    } finally {
      await registry.disposeAll();
    }
  });

  it("shows a turn's sign-out even when the last check could not reach the CLI", async () => {
    const fake = makeFakeDriver();
    let changed: Parameters<NonNullable<ProviderInstance["onSignInChanged"]>>[0] | undefined;
    const create = fake.driver.create;
    fake.driver.create = async (input) => {
      const instance = await create(input);
      instance.onSignInChanged = (listener) => { changed = listener; return () => {}; };
      return instance;
    };
    const registry = new ProviderRegistry([fake.driver]);
    try {
      await registry.load({ a: { driver: "fake" } });
      let answers = true;
      registry.get("a")!.snapshot = async (): Promise<ProviderSnapshot> => answers
        ? { state: "available", authenticated: true, account: "ed@example.com" }
        : { state: "unavailable", reason: "`agy` did not answer --version" };
      await registry.describe();
      // A check during a busy turn times out, then that turn says the saved sign-in is refused.
      answers = false;
      await registry.describe({ refresh: true });
      changed!({ authenticated: false, account: undefined });
      const row = (await registry.describeKnown()).find((entry) => entry.instanceId === "a")!.snapshot;
      expect(row).toEqual(expect.objectContaining({ state: "unavailable", authenticated: false }));
      expect(registry.signedIn("a")).toBe(false);
    } finally {
      await registry.disposeAll();
    }
  });
});

describe("sign-in from a device that cannot see the PC's browser", () => {
  it("marks a browser-mode sign-in and lets a code-flow start replace it", async () => {
    const dir = mkdtempSync(join(testHome(), "login-replace-"));
    const script = join(dir, "cli.cjs");
    writeFileSync(script, `
      require('node:fs').appendFileSync(process.env.CLAUDE_CONFIG_DIR, process.argv[2]);
      process.stdout.write('https://auth.example/device\\nCode: ABCD-EFGH\\n');
      setInterval(() => {}, 1000);
    `);
    const fake = makeFakeDriver({ kind: "claudeAgent" });
    const registry = new ProviderRegistry([{ ...fake.driver,
      defaultConfig: () => ({ cli: `"${process.execPath}" "${script}"` }),
      install: { login: { args: ["b"], deviceArgs: ["c"] } },
    }]);
    const first = join(dir, "first");
    const second = join(dir, "second");
    try {
      await registry.load({
        a: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: first } },
        b: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: second } },
      });
      await registry.startSignIn("a", false, "pc:");
      expect((await registry.describe()).find((row) => row.instanceId === "a")?.loginOpensBrowser).toBe(true);
      await registry.startSignIn("a", true, "pc:");
      expect(readFileSync(first, "utf8")).toBe("bc");
      expect((await registry.describe()).find((row) => row.instanceId === "a")?.loginOpensBrowser).toBeUndefined();
      await registry.cancelSignIn("a");
      await registry.startSignIn("a", false, "pc:");
      await registry.startSignIn("b", true, "pc:");
      const rows = await registry.describe();
      expect(rows.find((row) => row.instanceId === "a")?.loginState).toBe("cancelled");
      expect(rows.find((row) => row.instanceId === "b")?.loginState).toBe("pending");
      expect(readFileSync(second, "utf8")).toBe("c");
    } finally {
      await registry.disposeAll();
      removeTestData(dir);
    }
  });
});
