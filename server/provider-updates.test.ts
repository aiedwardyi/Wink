import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { CodexDriver } from "./drivers/codex.ts";
import { createWarmPool } from "./drivers/warm-pool.ts";
import { cliLauncher, findCliCandidates, refreshPathCache, resetCliPath, resetPathCacheForTests } from "./env-path.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import * as procs from "./procs.ts";
import { cliVersion, resolveCli } from "./procs.ts";
import { providerVersion } from "../shared/provider-update.ts";
import { ProviderUpdates, latestRelease, probeProvider, waitForInstaller } from "./provider-updates.ts";
import { keepLauncher, keptLaunchers } from "./engine-restore.ts";
import { createStartupTiming } from "./startup-timing.ts";
import { testHome } from "./testing/test-home.ts";

const row = {
  driverKind: "codex", cliDefault: "codex",
  snapshot: { state: "available", version: "codex-cli 0.9.0" },
  install: { command: { win32: "fake-install", darwin: "fake-install", linux: "fake-install" }, signInCommand: "never-login" },
};

function fixture() {
  let version = row.snapshot.version;
  const release = vi.fn();
  const deps = {
    nativeMuse: vi.fn(() => true),
    release, hold: vi.fn(() => release),
    latest: vi.fn(async () => "0.10.0"), probe: vi.fn(async (_cli: string): Promise<string | null> => version),
    install: vi.fn(async () => { version = "codex-cli 0.10.0"; }),
  };
  return { ...deps, service: new ProviderUpdates(deps) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  ["codex", '{"tag_name":"rust-v0.177.4"}', "0.177.4"],
  ["claudeAgent", "2.1.9\n", "2.1.9"],
  ["antigravityAgent", '{"version":"1.5.30"}', "1.5.30"],
  ["grokAgent", "1.0.112", "1.0.112"],
  ["museAgent", '{"version":"1.4.28-R10562.1"}', "1.4.28-R10562.1"],
  ["codex", '{"tag_name":"rust-v0.177.4-beta.1"}', null],
  ["claudeAgent", "error: expected 2.1.9", null],
])("reads the %s release feed without executing its contents", async (kind, body, expected) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  expect(await latestRelease(kind)).toBe(expected);
});

it.each([
  ["no saved channel", "", undefined, "stable"],
  ["an enterprise install", '[cli]\ninstaller = "internal"\nchannel = "enterprise"\n', undefined, "enterprise"],
  ["a channel key outside [cli]", '[model.local]\nchannel = "alpha"\n[cli]\ninstaller = "internal"\n', undefined, "stable"],
  ["GROK_CHANNEL", '[cli]\nchannel = "enterprise"\n', "alpha", "alpha"],
])("checks Grok's own release channel for %s", async (_name, config, env, channel) => {
  const home = join(testHome(), `grok-channel-${channel}-${Date.now()}`);
  mkdirSync(join(home, ".grok"), { recursive: true });
  if (config) writeFileSync(join(home, ".grok", "config.toml"), config);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("GROK_CHANNEL", env);
  const feed = vi.fn(async (_url: string) => new Response("1.0.112"));
  vi.stubGlobal("fetch", feed);
  expect(await latestRelease("grokAgent")).toBe("1.0.112");
  expect(feed.mock.calls[0]![0]).toBe(`https://x.ai/cli/${channel}`);
});

it("compares numeric revisions including Muse builds and ignores unknown versions", async () => {
  expect(providerVersion("2.1.5 (Claude Code)")).toBe("2.1.5");
  expect(providerVersion("codex-cli 1.2.3-alpha.4")).toBeNull();
  const f = fixture();
  f.latest.mockResolvedValue("1.4.28-R10.2");
  const muse = (version: string) => f.service.check({ ...row, driverKind: "museAgent", snapshot: { state: "available", version } });
  expect(await muse("muse 1.4.28-R9.3")).toMatchObject({ status: "available" });
  for (const version of ["1.4.28-R10.2", "1.4.28-R10.11", "1.5.0", "?"]) expect(await muse(version)).toBeNull();
});

it("does not offer or install a native update for a WSL-only Muse snapshot", async () => {
  const f = fixture();
  f.nativeMuse.mockReturnValue(false);
  const muse = { ...row, driverKind: "museAgent", cliDefault: "muse" };
  expect(await f.service.check(muse)).toBeNull();
  expect(await f.service.check(muse, true)).toBeNull();
  expect(f.probe).not.toHaveBeenCalled();
  expect(f.install).not.toHaveBeenCalled();
});

it("gates background notes by engine through verification, including helpers selected before the update", async () => {
  const f = fixture();
  const write = vi.fn(async (_prompt: string, _opts?: { signal?: AbortSignal }) => "notes");
  const notes = { driverKind: "claudeAgent", generateText: write };
  const other = { driverKind: "codex", generateText: vi.fn(async (_prompt: string) => "other") };
  f.service.guardHelpers(notes);
  f.service.guardHelpers(other);
  const controller = new AbortController();
  let verify!: (value: string) => void;
  f.probe.mockResolvedValueOnce("0.9.0").mockImplementationOnce(() => new Promise(resolve => { verify = resolve; }));
  const update = f.service.check({ ...row, driverKind: "claudeAgent", cliDefault: "claude" }, true);
  await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(2));
  const pending = notes.generateText("record", { signal: controller.signal });
  expect(await other.generateText("record")).toBe("other");
  expect(write).not.toHaveBeenCalled();
  verify("0.10.0");
  expect(await update).toMatchObject({ status: "updated" });
  expect(await pending).toBe("notes");
  expect(write).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledWith("record", { signal: controller.signal });
});

it("reviews a running reply's permission during an update and stops a waiting helper when cancelled", async () => {
  const f = fixture();
  const review = vi.fn(async (_prompt: string, _signal?: AbortSignal) => "allow");
  const write = vi.fn(async (_prompt: string, _opts?: { signal?: AbortSignal }) => "notes");
  const engine = { driverKind: "codex", reviewPermission: review, generateText: write };
  f.service.guardHelpers(engine);
  let verify!: (value: string) => void;
  f.probe.mockResolvedValueOnce("0.9.0").mockImplementationOnce(() => new Promise(resolve => { verify = resolve; }));
  const update = f.service.check(row, true);
  await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(2));
  const controller = new AbortController();
  expect(await engine.reviewPermission("run tests?", controller.signal)).toBe("allow");
  const notes = engine.generateText("record", { signal: controller.signal });
  controller.abort(new Error("reply ended"));
  await expect(notes).rejects.toThrow("reply ended");
  expect(write).not.toHaveBeenCalled();
  verify("0.10.0");
  expect(await update).toMatchObject({ status: "updated" });
});

it("defers model refresh and health probes for the updating engine through verification", async () => {
  const f = fixture();
  const snapshot = vi.fn(async () => ({ state: "available" as const }));
  const refreshModels = vi.fn(async () => {});
  const engine = { driverKind: "codex", snapshot, refreshModels };
  f.service.guardHelpers(engine);
  let verify!: (value: string) => void;
  f.probe.mockResolvedValueOnce("0.9.0").mockImplementationOnce(() => new Promise(resolve => { verify = resolve; }));
  const update = f.service.check(row, true);
  await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(2));
  const health = engine.snapshot();
  const models = engine.refreshModels();
  expect.soft(snapshot).not.toHaveBeenCalled();
  expect.soft(refreshModels).not.toHaveBeenCalled();
  verify("0.10.0");
  await Promise.all([update, health, models]);
  expect(snapshot).toHaveBeenCalledOnce();
  expect(refreshModels).toHaveBeenCalledOnce();
});

it("reads the full installed Muse build from its CLI banner", () => {
  expect(providerVersion("Muse Code 1.4.28 (1.4.28-R10562.1)")).toBe("1.4.28-R10562.1");
});

it("holds the engine until the warm child has closed before installing", async () => {
  const f = fixture();
  let close!: () => void;
  const closed = new Promise<void>((resolve) => { close = resolve; });
  const hold = async () => {
    f.hold();
    await closed;
    return f.release;
  };
  const service = new ProviderUpdates({ ...f, hold });
  const update = service.check(row, true);
  await vi.waitFor(() => expect(f.hold).toHaveBeenCalledOnce());
  expect(f.install).not.toHaveBeenCalled();
  expect(service.pending("codex")).toBeDefined();
  close();
  expect(await update).toMatchObject({ status: "updated" });
  expect(f.release).toHaveBeenCalledOnce();
});

it("dry run shares lookups and never invokes an installer or starts a CLI", async () => {
  const f = fixture();
  const results = await Promise.all([f.service.check(row), f.service.check(row)]);
  expect(results[0]).toEqual({ installed: "0.9.0", latest: "0.10.0", status: "available" });
  expect(f.latest).toHaveBeenCalledTimes(1);
  expect(f.probe).not.toHaveBeenCalled();
  expect(f.install).not.toHaveBeenCalled();
});

it("probes the working CLI on disk after failure and picks up a replacement on retry", async () => {
  const file = join(testHome(), "fake-provider.cjs");
  const write = (version: string) => writeFileSync(file, `if (process.argv[2] !== "--version") process.exit(1); console.log("${version}");`);
  write("0.9.0");
  const cli = `"${process.execPath}" "${file}"`;
  const fake = { ...row, cliDefault: cli };
  const install = vi.fn(async () => write("0.10.0")).mockRejectedValueOnce(Error("download failed"));
  const service = new ProviderUpdates({ ...fixture(), probe: probeProvider, install });
  expect(await service.check(fake, true)).toMatchObject({ status: "failed", installed: "0.9.0" });
  expect(await probeProvider(cli)).toBe("0.9.0");
  expect(await service.check(fake, true)).toMatchObject({ status: "updated", installed: "0.10.0" });
  expect(install).toHaveBeenCalledTimes(2);
});

it("refuses missing, custom, child account and unsupported installations even on POST", async () => {
  const f = fixture();
  for (const change of [{ snapshot: { ...row.snapshot, state: "unavailable" } }, { cli: "wsl codex" },
    { accountOf: "codex" }, { driverKind: "unknown" }, { install: undefined }]) {
    expect(await f.service.check({ ...row, ...change }, true)).toBeNull();
  }
  expect(f.install).not.toHaveBeenCalled();
  expect(f.latest).not.toHaveBeenCalled();
});

it("updates an AI that bots, accounts or worker panes are using, without waiting for them", async () => {
  const f = fixture();
  // Every reply, account and worker pane on this AI stays busy through the update.
  const busy = vi.fn(async () => true);
  const deps = { ...f, busy };
  const service = new ProviderUpdates(deps);
  expect(await service.check(row, true)).toMatchObject({ status: "updated", installed: "0.10.0" });
  expect(f.hold).toHaveBeenCalledOnce();
  expect(f.install).toHaveBeenCalledOnce();
  expect(f.release).toHaveBeenCalledOnce();
});

it("shares the update across simultaneous clicks, runs only the installer, and verifies the new version", async () => {
  const f = fixture();
  f.install.mockImplementationOnce(async () => {
    expect(f.service.pending("codex")).toBeDefined();
    expect(f.service.pending("claudeAgent")).toBeUndefined();
    f.probe.mockResolvedValue("codex-cli 0.10.1");
  });
  const results = await Promise.all([f.service.check(row, true), f.service.check(row, true)]);
  expect(f.install).toHaveBeenCalledTimes(1);
  expect(f.install).toHaveBeenCalledWith("codex", "fake-install");
  expect(f.probe).toHaveBeenCalledTimes(2);
  expect(results[0]).toMatchObject({ status: "updated", installed: "0.10.1" });
  expect(results[1]).toEqual(results[0]);
  expect(f.service.pending("codex")).toBeUndefined();
  expect(f.release).toHaveBeenCalledOnce();
});

it("rechecks stale offers before installing", async () => {
  const f = fixture();
  f.probe.mockResolvedValue("codex-cli 0.11.0");
  expect(await f.service.check(row, true)).toMatchObject({ status: "current", installed: "0.11.0" });
  expect(f.install).not.toHaveBeenCalled();
});

it.each([true, false])("keeps the old CLI working after a failed or ineffective installer (throws %s)", async (throws) => {
  const f = fixture();
  f.install.mockImplementationOnce(async () => { if (throws) throw Error("offline"); });
  expect(await f.service.check(row, true)).toMatchObject({ status: "failed", installed: "0.9.0" });
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.probe).toHaveBeenCalledTimes(2);
  expect(await f.probe("codex")).toBe(row.snapshot.version);
  expect(await f.service.check(row, true)).toMatchObject({ status: "updated" });
});

it("discards only the updated executable from a scan that began before the reset", async () => {
  const bin = join(testHome(), "update-scan");
  mkdirSync(bin, { recursive: true });
  vi.stubEnv("OMB_EXTRA_PATH", bin);
  resetPathCacheForTests();
  const scan = refreshPathCache(["updated-tool", "other-tool"]);
  resetCliPath("updated-tool");
  await scan;
  for (const name of ["updated-tool", "other-tool"]) {
    writeFileSync(join(bin, name + (process.platform === "win32" ? ".CMD" : "")), "fixture");
  }
  expect(findCliCandidates("updated-tool")).toHaveLength(1);
  expect(findCliCandidates("other-tool")).toEqual([]);
});

it("stops a stalled installer that ignores the first timeout and releases the engine", async () => {
  const kill = vi.fn();
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null });
  vi.useFakeTimers();
  vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" }, kill: { value: kill } }));
  try {
    const f = fixture();
    f.install.mockImplementation(() => waitForInstaller(child as ChildProcess));
    const result = f.service.check(row, true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(kill).toHaveBeenCalledWith(-child.pid, "SIGTERM");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
    expect(await result).toMatchObject({ status: "failed" });
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.service.pending(row.driverKind)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("fails a Windows update whose installer cannot be stopped and releases the engine", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, kill: vi.fn() });
  const stop = vi.spyOn(procs, "killCliTree").mockImplementation(() => {});
  vi.useFakeTimers();
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  try {
    const f = fixture();
    f.install.mockImplementation(() => waitForInstaller(child as unknown as ChildProcess));
    const result = f.service.check(row, true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(stop).toHaveBeenCalledWith(child);
    expect(f.service.pending(row.driverKind)).toBeDefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.kill).toHaveBeenCalled();
    expect(await result).toMatchObject({ status: "failed", installed: "0.9.0" });
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.service.pending(row.driverKind)).toBeUndefined();
  } finally {
    stop.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(["no launcher answers", "the launcher answers", "a later Update is installing"])("puts the launcher back only once a timed-out installer exits, unless %s", async (then) => {
  const child = Object.assign(new ChildProcess(), { kill: vi.fn<ChildProcess["kill"]>(() => true) });
  const stop = vi.spyOn(procs, "killCliTree").mockImplementation(() => {});
  vi.useFakeTimers();
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  try {
    const f = fixture();
    const restores: ReturnType<typeof vi.fn<() => boolean>>[] = [];
    const keep = () => ({ restore: restores[restores.push(vi.fn(() => true)) - 1]!, settle: vi.fn() });
    const service = new ProviderUpdates({ ...f, keep });
    f.probe.mockResolvedValueOnce("codex-cli 0.9.0").mockResolvedValue(null);
    f.install.mockImplementationOnce(() => waitForInstaller(child));
    const result = service.check(row, true);
    await vi.advanceTimersByTimeAsync(310_000);
    expect(child.kill).toHaveBeenCalled();
    expect(await result).toMatchObject({ status: "failed" });
    expect(f.release).toHaveBeenCalledOnce();
    expect(service.pending(row.driverKind)).toBeUndefined();
    // Still alive and still writing: nothing is put back on a timer.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(restores[0]).not.toHaveBeenCalled();
    let finish!: () => void;
    if (then === "the launcher answers") f.probe.mockResolvedValue("codex-cli 0.9.0");
    if (then === "a later Update is installing") {
      f.probe.mockResolvedValueOnce("codex-cli 0.9.0");
      f.install.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
      void service.check(row, true);
      await vi.waitFor(() => expect(f.install).toHaveBeenCalledTimes(2));
    }
    const probes = f.probe.mock.calls.length;
    child.emit("exit", 1, null);
    child.emit("close", 1, null);
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(probes + 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(restores[0]).toHaveBeenCalledTimes(then === "no launcher answers" ? 1 : 0);
    finish?.();
  } finally {
    stop.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("runs the copy an update installed when an older one stays first on PATH, and keeps the older one", async () => {
  const exe = process.platform === "win32" ? "codex.cmd" : "codex";
  const [npm, standalone] = ["npm", "standalone"].map((name) => join(testHome(), `codex-${name}-${Date.now()}`, exe));
  for (const file of [npm!, standalone!]) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "", { mode: 0o755 });
  }
  vi.stubEnv("PATH", [join(npm!, ".."), join(standalone!, "..")].join(delimiter));
  resetPathCacheForTests();
  try {
    const f = fixture();
    let installed = false;
    f.install.mockImplementation(async () => { installed = true; });
    // Windows lists a launcher with the PATHEXT case.
    const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
    f.probe.mockImplementation(async (cli: string) => (installed && same(cli, standalone!) ? "codex-cli 0.10.0" : "codex-cli 0.9.0"));
    expect(await f.service.check(row, true)).toMatchObject({ status: "updated", installed: "0.10.0" });
    expect(same(cliLauncher("codex"), standalone!)).toBe(true);
    expect(findCliCandidates("codex").map((file) => file.toLowerCase())).toEqual([npm!.toLowerCase(), standalone!.toLowerCase()]);
  } finally {
    resetPathCacheForTests();
  }
});

it("puts back the launcher an interrupted install left under its aside name, so a later Update can retry", async () => {
  const dir = join(testHome(), `launcher-restore-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const launcher = join(dir, "grok.exe");
  writeFileSync(launcher, "0.9.0");
  const f = fixture();
  const service = new ProviderUpdates({ ...f, keep: () => keepLauncher(launcher) });
  f.probe.mockImplementation(async () => readFileSync(launcher, "utf8") || null);
  // Renamed aside, then stopped before the new copy was whole.
  f.install.mockImplementation(async () => {
    renameSync(launcher, launcher + ".old");
    writeFileSync(launcher, "");
    throw new Error("Provider installation timed out");
  });
  expect(await service.check(row, true)).toMatchObject({ status: "failed", installed: "0.9.0" });
  expect(readFileSync(launcher, "utf8")).toBe("0.9.0");
  expect(existsSync(launcher + ".old")).toBe(true);
  expect(await service.check(row, true)).toMatchObject({ status: "failed", installed: "0.9.0" });
  expect(f.install).toHaveBeenCalledTimes(2);
});

it("puts back the launcher an installer overwrote in place and failed, so the old version still answers", async () => {
  const d = launcherDirs("launcher-inplace");
  const f = fixture();
  f.probe.mockImplementation(async () => d.read(d.launcher));
  const service = new ProviderUpdates({ ...f, keep: (cli: string, kind: string) => keepLauncher(d.launcher, { dir: d.data, kind, cli }) });
  // Overwritten in place, then failed: no renamed sibling holds the old launcher.
  f.install.mockImplementation(async () => {
    writeFileSync(d.launcher, "");
    throw new Error("Provider installation failed");
  });
  expect(await service.check(row, true)).toMatchObject({ status: "failed", installed: "0.9.0" });
  expect(d.read(d.launcher)).toBe("0.9.0");
  expect(d.records()).toEqual([]);
  resetPathCacheForTests();
});

function launcherDirs(name: string) {
  const root = join(testHome(), `${name}-${Date.now()}`);
  const [bin, data] = [join(root, "bin"), join(root, "data")];
  mkdirSync(bin, { recursive: true });
  vi.stubEnv("OMB_EXTRA_PATH", bin);
  resetPathCacheForTests();
  const launcher = join(bin, "grok.exe");
  writeFileSync(launcher, "0.9.0");
  const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") || null : null;
  const records = () => existsSync(join(data, "engine-restore")) ? readdirSync(join(data, "engine-restore")) : [];
  return { bin, data, launcher, read, records };
}

it("keeps the only good copy after an interrupted overwrite outside the new search path", () => {
  const d = launcherDirs("launcher-extra-path");
  keepLauncher(d.launcher, { dir: d.data, kind: "grokAgent", cli: "grok" });
  writeFileSync(d.launcher, "");
  vi.stubEnv("OMB_EXTRA_PATH", "");
  resetPathCacheForTests();
  expect(keptLaunchers(d.data)).toEqual([]);
  vi.stubEnv("OMB_EXTRA_PATH", d.bin);
  resetPathCacheForTests();
  expect(readdirSync(d.bin).map((name) => d.read(join(d.bin, name)))).toContain("0.9.0");
});

it("never restores or removes a stale read-only grok.exe.wink-kept after an in-place failure", async () => {
  const d = launcherDirs("launcher-stale");
  const stale = d.launcher + ".wink-kept";
  writeFileSync(stale, "0.7.0", { mode: 0o444 });
  const f = fixture();
  f.probe.mockImplementation(async () => d.read(d.launcher));
  f.install.mockImplementation(async () => {
    writeFileSync(d.launcher, "");
    throw new Error("interrupted");
  });
  const service = new ProviderUpdates({ ...f, keep: (cli, kind) => keepLauncher(d.launcher, { dir: d.data, kind, cli }) });
  expect(await service.check(row, true)).toMatchObject({ status: "failed", installed: "0.9.0" });
  expect(d.read(d.launcher)).toBe("0.9.0");
  expect(d.read(stale)).toBe("0.7.0");
  expect(readdirSync(d.bin).sort()).toEqual(["grok.exe", "grok.exe.wink-kept"]);
});

it("does not restore or settle a replaced backup after restart", () => {
  const d = launcherDirs("launcher-replaced");
  keepLauncher(d.launcher, { dir: d.data, kind: "grokAgent", cli: "grok" });
  const backup = join(d.bin, readdirSync(d.bin).find((name) => name !== "grok.exe")!);
  writeFileSync(d.launcher, "");
  writeFileSync(backup, "foreign");
  const [{ kept }] = keptLaunchers(d.data);
  expect(kept.restore()).toBe(false);
  kept.settle();
  expect(d.read(backup)).toBe("foreign");
  expect(d.read(d.launcher)).toBeNull();
});

it("restores a repointed launcher link without writing into the new version", async (ctx) => {
  const d = launcherDirs("launcher-link");
  const next = join(d.bin, "next");
  renameSync(d.launcher, join(d.bin, "previous"));
  writeFileSync(next, "");
  try {
    symlinkSync("previous", d.launcher, "file");
  } catch (error) {
    if (process.platform === "win32" && error instanceof Error && "code" in error && error.code === "EPERM") {
      return ctx.skip("Windows refused to create a file symlink (EPERM)");
    }
    throw error;
  }
  const f = fixture();
  f.probe.mockImplementation(async () => d.read(d.launcher));
  let files: string[] = [];
  f.install.mockImplementation(async () => {
    files = readdirSync(d.bin);
    unlinkSync(d.launcher);
    symlinkSync("next", d.launcher, "file");
    throw new Error("interrupted");
  });
  const service = new ProviderUpdates({ ...f, keep: (cli, kind) => keepLauncher(d.launcher, { dir: d.data, kind, cli }) });
  const result = await service.check(row, true);
  expect(readFileSync(next, "utf8")).toBe("");
  expect(files.sort()).toEqual(["grok.exe", "next", "previous"]);
  expect(readlinkSync(d.launcher)).toBe("previous");
  expect(result).toMatchObject({ status: "failed", installed: "0.9.0" });
});

it.each(["missing", "a different file", "in a folder Wink no longer searches", "answering"])("settles a launcher an update noted before Wink stopped during it (launcher %s)", async (state) => {
  const d = launcherDirs("launcher-restart");
  const f = fixture();
  f.probe.mockImplementation(async () => d.read(d.launcher));
  const service = new ProviderUpdates({ ...f, keep: (cli: string, kind: string) => keepLauncher(d.launcher, { dir: d.data, kind, cli }) });
  // Wink stops while the installer has the launcher renamed aside.
  f.install.mockImplementation(() => {
    renameSync(d.launcher, d.launcher + ".old");
    if (state === "a different file") writeFileSync(d.launcher, "");
    if (state === "answering") writeFileSync(d.launcher, "0.10.0");
    return new Promise<void>(() => {});
  });
  void service.check(row, true);
  await vi.waitFor(() => expect(f.install).toHaveBeenCalledOnce());
  expect(d.records()).toEqual(["codex.json"]);
  if (state === "in a folder Wink no longer searches") {
    vi.stubEnv("OMB_EXTRA_PATH", "");
    resetPathCacheForTests();
  }
  const after = fixture();
  after.probe.mockImplementation(async () => d.read(d.launcher));
  await new ProviderUpdates(after).recover(keptLaunchers(d.data));
  expect(d.records()).toEqual([]);
  const putBack = state === "missing" || state === "a different file";
  expect(d.read(d.launcher)).toBe(putBack ? "0.9.0" : state === "answering" ? "0.10.0" : null);
  expect(existsSync(d.launcher + ".old")).toBe(putBack ? state === "a different file" : true);
  expect(after.probe).toHaveBeenCalledTimes(state === "in a folder Wink no longer searches" ? 0 : 1);
  resetPathCacheForTests();
});

it.each(["updated", "failed with a launcher that answers", "failed and put back"])("leaves no launcher note once an update has %s", async (ending) => {
  const d = launcherDirs("launcher-note");
  const f = fixture();
  f.probe.mockImplementation(async () => d.read(d.launcher));
  const service = new ProviderUpdates({ ...f, keep: (cli: string, kind: string) => keepLauncher(d.launcher, { dir: d.data, kind, cli }) });
  let noted: string[] = [];
  f.install.mockImplementation(async () => {
    noted = d.records();
    if (ending === "updated") return writeFileSync(d.launcher, "0.10.0");
    if (ending === "failed and put back") {
      renameSync(d.launcher, d.launcher + ".old");
      writeFileSync(d.launcher, "");
    }
    throw new Error("Provider installation failed");
  });
  expect(await service.check(row, true)).toMatchObject({ status: ending === "updated" ? "updated" : "failed" });
  expect(noted).toEqual(["codex.json"]);
  expect(d.records()).toEqual([]);
  expect(d.read(d.launcher)).toBe(ending === "updated" ? "0.10.0" : "0.9.0");
  resetPathCacheForTests();
});

it("keeps another engine on the later PATH hit that answered while probing the updated one", async () => {
  const dirs = ["path-one", "path-two"].map((name) => join(testHome(), name));
  for (const [i, dir] of dirs.entries()) {
    mkdirSync(dir, { recursive: true });
    const script = i ? 'if (process.argv[2] === "--version") console.log("1.1.1");' : "process.exit(33);";
    for (const name of ["other-cli", "other-cli.js"]) writeFileSync(join(dir, name), `#!/usr/bin/env node\n${script}\n`);
    chmodSync(join(dir, "other-cli"), 0o755);
    writeFileSync(join(dir, "other-cli.cmd"), '@"%~dp0\\other-cli.js" %*\r\n');
  }
  vi.stubEnv("PATH", dirs.join(delimiter) + delimiter + process.env.PATH);
  resetPathCacheForTests();
  expect(await new Promise((resolve) => cliVersion("other-cli", {}, resolve))).toBe("1.1.1");
  expect(JSON.stringify(resolveCli("other-cli"))).toContain("path-two");
  const updated = join(testHome(), "updated-provider.cjs");
  writeFileSync(updated, 'console.log("2.0.0");');
  expect(await probeProvider(`"${process.execPath}" "${updated}"`)).toBe("2.0.0");
  expect(JSON.stringify(resolveCli("other-cli"))).toContain("path-two");
});

function writeProbeLauncher(bin: string, cli: string, tag: string, body: string) {
  const js = join(bin, `${cli}-${tag}.js`);
  writeFileSync(js, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  if (process.platform === "win32") {
    const cmd = join(bin, `${cli}.cmd`);
    writeFileSync(cmd, `@"%~dp0\\${basename(js)}" %*\r\n`);
    return cmd;
  }
  const file = join(bin, cli);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

it.each(["slow", "missing", "nonzero"] as const)("keeps a launcher that answers --version after the time limit, and still restores %s", async (mode) => {
  const root = join(testHome(), `launcher-timeout-${mode}-${Date.now()}`);
  const [bin, data] = [join(root, "bin"), join(root, "data")];
  mkdirSync(bin, { recursive: true });
  vi.stubEnv("OMB_EXTRA_PATH", bin);
  resetPathCacheForTests();
  try {
    const cli = `probe-${mode}-${Date.now()}`;
    const launcher = writeProbeLauncher(bin, cli, "old", 'console.log("0.9.0");');
    keepLauncher(cliLauncher(cli), { dir: data, kind: "codex", cli });
    renameSync(launcher, `${launcher}.old`);
    if (mode === "slow") {
      const mark = JSON.stringify(join(root, "scanned"));
      writeProbeLauncher(bin, cli, "new", `const fs = require("node:fs"); if (!fs.existsSync(${mark})) { fs.writeFileSync(${mark}, "1"); setTimeout(() => console.log("0.10.0"), 10500); } else console.log("0.10.0");`);
    } else if (mode === "nonzero") {
      writeProbeLauncher(bin, cli, "fail", "process.exit(1);");
    }
    await new ProviderUpdates({ ...fixture(), probe: (target: string) => probeProvider(target, 150) }).recover(keptLaunchers(data));
    expect(existsSync(join(data, "engine-restore")) ? readdirSync(join(data, "engine-restore")) : []).toEqual([]);
    expect(await probeProvider(cli)).toBe(mode === "slow" ? "0.10.0" : "0.9.0");
  } finally {
    resetPathCacheForTests();
  }
});

it("does not block app startup on launcher recovery and only holds launches of the recovering AI", async () => {
  const d = launcherDirs("launcher-startup");
  keepLauncher(d.launcher, { dir: d.data, kind: "codex", cli: "codex" });
  const pool = createWarmPool({ totalmem: () => 64 * 1024 ** 3, freemem: () => 32 * 1024 ** 3, cpus: () => 16 });
  let settleCodex!: (version: string | null) => void;
  const providerUpdates = new ProviderUpdates({
    nativeMuse: () => true,
    latest: async () => null,
    probe: () => new Promise<string | null>((resolve) => { settleCodex = resolve; }),
    install: async () => {},
    hold: (engine) => pool.update(engine, "CLI update"),
  });
  const codexCatalog = vi.fn();
  const codexGenerate = vi.fn(async () => "codex-ok");
  const codexSnapshot = vi.fn(async () => ({ state: "available" as const }));
  const claudeGenerate = vi.fn(async () => "claude-ok");
  const claudeSnapshot = vi.fn(async () => ({ state: "available" as const }));
  const fakeDriver = (kind: string, hooks: { catalog?: () => void; generate: () => Promise<string>; snapshot: () => Promise<{ state: "available" }> }) => ({
    driverKind: kind,
    metadata: { displayName: kind },
    models: { default: "m1", options: [{ id: "m1", label: "M1" }] },
    defaultConfig: () => ({ cli: kind }),
    decodeConfig: (raw: { cli?: string }) => ({ cli: raw.cli ?? kind }),
    async create(input: { instanceId: string; enabled: boolean; deferCatalog?: Promise<void> }) {
      const modelsReady = input.deferCatalog ? input.deferCatalog.then(() => hooks.catalog?.()) : undefined;
      if (!modelsReady) hooks.catalog?.();
      return {
        instanceId: input.instanceId, driverKind: kind, displayName: kind, enabled: input.enabled,
        models: { default: "m1", options: [{ id: "m1", label: "M1" }] },
        modelsReady,
        adapter: { capabilities: {} },
        generateText: hooks.generate,
        snapshot: hooks.snapshot,
        refreshModels: async () => hooks.catalog?.(),
        dispose: async () => {},
      };
    },
  });
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.lastIndexOf("\n", source.indexOf("providerUpdates.recover(")) + 1;
  const slice = source.slice(start, source.indexOf("const bundledSkills"));
  let booted = false;
  let registry!: ProviderRegistry;
  // SAFETY: the VM snippet runs server/index.ts's boot slice and returns its ProviderRegistry.
  const boot = (runInNewContext(`(async () => { ${ts.transpile(slice, { target: ts.ScriptTarget.ES2022 })}\n return registry; })()`, {
    providerUpdates, keptLaunchers, DATA_DIR: d.data, ProviderRegistry,
    BUILT_IN_DRIVERS: [
      fakeDriver("codex", { catalog: codexCatalog, generate: codexGenerate, snapshot: codexSnapshot }),
      fakeDriver("claudeAgent", { generate: claudeGenerate, snapshot: claudeSnapshot }),
    ],
    startupTiming: createStartupTiming({ write: () => {} }),
    instanceConfigs: () => ({ codex: { driver: "codex" }, claude: { driver: "claudeAgent" } }),
    cfg: {}, accounts: { snapshot: [] },
  }) as Promise<ProviderRegistry>).then((loaded) => { registry = loaded; booted = true; });
  try {
    await new Promise(setImmediate);
    expect(booted).toBe(true);
    expect(providerUpdates.pending("codex")).toBeDefined();
    expect(providerUpdates.pending("claudeAgent")).toBeUndefined();
    expect(codexCatalog).not.toHaveBeenCalled();

    const claude = registry.get("claude")!;
    const codex = registry.get("codex")!;
    const captured = { generation: 0, incarnation: "a", identity: "x" };
    expect(await claude.generateText!("hi")).toBe("claude-ok");
    expect(await claude.snapshot()).toEqual({ state: "available" });
    const claudeLease = pool.reserve({ engine: "claudeAgent", instanceId: "claude", threadId: "t1" }, "fp", captured, "kept");
    expect(claudeLease).not.toBe("denied");
    if (claudeLease === "busy" || claudeLease === "denied") throw new Error(claudeLease);
    claudeLease.release("done");

    const codexText = codex.generateText!("hi");
    const codexSnap = codex.snapshot();
    await new Promise(setImmediate);
    expect(codexGenerate).not.toHaveBeenCalled();
    expect(codexSnapshot).not.toHaveBeenCalled();
    expect(pool.reserve({ engine: "codex", instanceId: "codex", threadId: "t2" }, "fp", captured, "kept")).toBe("denied");

    settleCodex("codex-cli 0.10.0");
    expect(await codexText).toBe("codex-ok");
    expect(await codexSnap).toEqual({ state: "available" });
    await codex.modelsReady;
    expect(codexCatalog).toHaveBeenCalledOnce();
    expect(providerUpdates.pending("codex")).toBeUndefined();
    expect(d.records()).toEqual([]);
    const codexLease = pool.reserve({ engine: "codex", instanceId: "codex", threadId: "t2" }, "fp", captured, "kept");
    expect(codexLease).not.toBe("denied");
    if (codexLease === "busy" || codexLease === "denied") throw new Error(codexLease);
    codexLease.release("done");
  } finally {
    settleCodex?.("codex-cli 0.10.0");
    await boot;
    await registry?.disposeAll();
    resetPathCacheForTests();
  }
});

it("defers Codex startup catalog spawn until launcher recovery settles", async () => {
  let settle!: () => void;
  const deferCatalog = new Promise<void>((resolve) => { settle = resolve; });
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => {
    const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
    const stdio: [PassThrough, PassThrough, PassThrough, null, null] = [stdin, stdout, stderr, null, null];
    const child = Object.assign(new ChildProcess(), {
      stdin, stdout, stderr, stdio,
      kill: vi.fn<ChildProcess["kill"]>(() => true),
    });
    queueMicrotask(() => child.emit("close", 1));
    return child;
  });
  const instance = await CodexDriver.create({
    instanceId: "codex", displayName: "Codex", environment: {}, enabled: true,
    config: CodexDriver.defaultConfig(), deferCatalog,
  });
  try {
    expect(spawn).not.toHaveBeenCalled();
    settle();
    await instance.modelsReady;
    expect(spawn).toHaveBeenCalledOnce();
  } finally {
    spawn.mockRestore();
    await instance.dispose();
  }
});
