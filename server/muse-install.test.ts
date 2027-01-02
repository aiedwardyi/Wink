import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderSnapshot } from "./contracts.ts";
import { watchInstall } from "./install-watch.ts";
import { ProviderUpdates, installProvider, removeHalf } from "./provider-updates.ts";
import { MUSE_HIDDEN_UPDATE, museInstaller } from "./testing/fake-muse-install.ts";
import { testHome } from "./testing/test-home.ts";
import { updateNotes } from "./update-notes.ts";

vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return { ...real, spawn: vi.fn(real.spawn) };
});
vi.mock("./install-watch.ts", async (load) => {
  const real = await load<typeof import("./install-watch.ts")>();
  return { ...real, watchInstall: vi.fn((kind: string) => { const watch = real.watchInstall(kind); return { ...watch, start: vi.fn(watch.start) }; }) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const ended = () => spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;
const HOUR = 3_600_000;

// Muse's own launcher gives up on a lock like this one for 30 seconds.
it.runIf(process.platform === "win32").each<[string, { holder?: () => number; made: number; began: number; stays?: boolean }]>([
  ["the lock its stopped launcher left", { holder: ended, made: 0, began: -HOUR }],
  ["a lock whose number a new process has now", { holder: () => process.pid, made: -HOUR, began: -2 * HOUR }],
  ["a lock without a number", { made: 0, began: -HOUR }],
  ["not a lock from before this install", { holder: ended, made: -HOUR, began: 0, stays: true }],
  ["not a lock of a launcher that still runs", { holder: () => process.pid, made: 1000, began: -HOUR, stays: true }],
])("takes away %s, and never Muse itself", async (name, { holder, made, began, stays }) => {
  const root = join(testHome(), `muse-install-${name.replaceAll(" ", "-")}`), dir = join(root, "Programs", "muse"), lock = join(dir, ".muse-update-lock");
  mkdirSync(lock, { recursive: true });
  const muse = [".muse-launcher.ps1", ".muse-update.1.exe", ".muse-version", "muse-bin-1.0.0-R1.exe", "muse.cmd"];
  for (const file of muse) writeFileSync(join(dir, file), "theirs");
  const pid = holder?.();
  if (pid) {
    writeFileSync(join(lock, "pid"), `${pid}\n`);
    writeFileSync(join(dir, `.muse-update.${pid}.exe`), "half");
  }
  const now = Date.now(), at = new Date(now + made);
  utimesSync(lock, at, at);
  vi.stubEnv("LOCALAPPDATA", root);
  try {
    await removeHalf("museAgent", { id: "a", at: now + began });
  } finally {
    vi.unstubAllEnvs();
  }
  expect(existsSync(lock)).toBe(Boolean(stays));
  expect(readdirSync(dir).filter((file) => file !== ".muse-update-lock").sort()).toEqual([...muse, ...(stays ? [`.muse-update.${pid}.exe`] : [])].sort());
}, 30_000);

it.runIf(process.platform === "win32").each([
  ["failed", true],
  ["was cancelled", true],
  ["Wink was closed in the middle of", false],
])("the next start leaves another program's later download alone after an install that %s: %s", async (how, stays) => {
  const root = join(testHome(), `muse-next-start-${how.replaceAll(" ", "-")}`), lock = join(root, "Programs", "muse", ".muse-update-lock");
  const start = () => {
    const notes = updateNotes(root);
    return { notes, updates: new ProviderUpdates({
      notes, nativeMuse: () => true, hold: () => () => {}, latest: async () => null, probe: async () => null,
      install: (_kind, _command, run) => new Promise((_, reject) => {
        if (how === "failed") reject(new Error("failed"));
        run!.signal.addEventListener("abort", () => reject(new Error("ended")));
      }),
    }) };
  };
  const { updates } = start();
  updates.install("museAgent", "made-up-muse", "fake-install");
  if (how === "failed") await updates.pending("museAgent");
  if (how === "was cancelled") await updates.cancel("museAgent");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "pid"), `${ended()}\n`);
  const later = new Date(Date.now() + HOUR);
  utimesSync(lock, later, later);
  const next = start();
  vi.stubEnv("LOCALAPPDATA", root);
  try {
    await removeHalf("museAgent", next.notes.get("museAgent")!.first!);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(existsSync(lock)).toBe(stays);
  // Its launcher may never answer: Install is offered all the same.
  const instance = { driverKind: "museAgent", snapshot: async (): Promise<ProviderSnapshot> => ({ state: "unavailable", cliMissing: false }) };
  next.updates.guardHelpers(instance);
  expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
}, 30_000);

/** Muse 1.0.0-R1 with 2.0.0-R1 out, updated by Wink's own steps and a stand-in for Meta's installer. */
function museUpdates(name: string) {
  const root = join(testHome(), `muse-update-${name}`), dir = join(root, "Programs", "muse"), lock = join(dir, ".muse-update-lock");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".muse-version"), "1.0.0-R1");
  vi.stubEnv("LOCALAPPDATA", root);
  vi.stubEnv("VITEST", undefined);
  vi.stubGlobal("fetch", async () => new Response());
  const command = museInstaller(dir, "2.0.0-R1"), ended = vi.fn();
  const updates = new ProviderUpdates({
    nativeMuse: () => true, hold: () => () => {}, latest: async () => "2.0.0-R1", install: installProvider, ended,
    probe: async () => readFileSync(join(dir, ".muse-version"), "utf8").trim(),
  });
  const install = async () => {
    updates.install("museAgent", "made-up-muse", command);
    await updates.pending("museAgent");
    return updates.firstInstalls().museAgent;
  };
  const press = () => updates.check({
    driverKind: "museAgent", cliDefault: "made-up-muse", snapshot: { state: "available", version: "1.0.0-R1" }, install: { command: { win32: command } },
  }, true);
  return { dir, lock, command, press, install, updates, ended };
}

it.runIf(process.platform === "win32").each<[string, () => number, number]>([
  ["whose number a new program has now", () => process.pid, -72 * HOUR],
  ["its launcher left a moment ago", ended, 0],
])("updates on the first press over a lock %s", async (name, holder, made) => {
  const { lock, press } = museUpdates(name.replaceAll(" ", "-"));
  mkdirSync(lock);
  writeFileSync(join(lock, "pid"), `${holder()}\n`);
  const at = new Date(Date.now() + made);
  utimesSync(lock, at, at);
  expect(await press()).toMatchObject({ status: "updated", installed: "2.0.0-R1" });
  expect(existsSync(lock)).toBe(false);
}, 60_000);

// Held in memory, its 405 MB take over 4 GB, and a PC without those never gets the update.
it.runIf(process.platform === "win32")("lets Muse's launcher write its download straight to the disk", async () => {
  const { dir, press } = museUpdates("memory");
  expect(await press()).toMatchObject({ status: "updated", installed: "2.0.0-R1" });
  expect(readdirSync(dir)).toEqual([".muse-version"]);
}, 60_000);

it.runIf(process.platform === "win32")("still hears why Muse's launcher gave up", async () => {
  const { dir, press, ended } = museUpdates("refused");
  writeFileSync(join(dir, ".refuse"), "");
  expect(await press()).toMatchObject({ status: "failed", installed: "1.0.0-R1", reason: "space" });
  expect(ended).toHaveBeenCalledWith("museAgent", "failed", expect.objectContaining({ output: expect.stringContaining("muse: not enough space") }));
}, 60_000);

it.runIf(process.platform === "win32").each(["ends", "never ends"])("waits for an update Muse runs by itself, and leaves its lock alone, when that one %s", async (how) => {
  const { dir, lock, command, press } = museUpdates(how.replace(" ", "-"));
  const hidden = spawn(process.execPath, ["-e", MUSE_HIDDEN_UPDATE, dir, "2.0.0-R1"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  try {
    await once(hidden.stdout, "data");
    vi.mocked(spawn).mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const update = press();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled(), { timeout: 30_000 });
    expect(vi.mocked(spawn).mock.calls[0]![1].join(" ")).not.toContain(command);
    expect(existsSync(lock)).toBe(true);
    // What Muse's update still moves keeps the wait going.
    expect(vi.mocked(watchInstall).mock.results.at(-1)!.value.start).toHaveBeenCalledWith(hidden.pid, expect.any(Function));
    if (how === "ends") hidden.stdin.end();
    else vi.advanceTimersByTime(300_000);
    expect(await update).toMatchObject(how === "ends" ? { status: "updated", installed: "2.0.0-R1" } : { status: "failed", reason: "stopped" });
    expect(existsSync(lock)).toBe(how !== "ends");
    if (how !== "ends") expect(hidden.exitCode).toBeNull();
  } finally {
    hidden.kill();
  }
}, 60_000);

it.runIf(process.platform === "win32")("installs Muse over the lock an earlier install outside Wink left", async () => {
  const { dir, lock, install } = museUpdates("first");
  writeFileSync(join(dir, ".muse-version"), "");
  mkdirSync(lock);
  writeFileSync(join(lock, "pid"), `${process.pid}\n`);
  const at = new Date(Date.now() - 72 * HOUR);
  utimesSync(lock, at, at);
  expect(await install()).toMatchObject({ status: "installed" });
}, 60_000);

it.runIf(process.platform === "win32")("ends a first install on Cancel while it waits for Muse's own update, which goes on", async () => {
  const { dir, lock, install, updates } = museUpdates("cancel");
  writeFileSync(join(dir, ".muse-version"), "");
  const hidden = spawn(process.execPath, ["-e", MUSE_HIDDEN_UPDATE, dir, "2.0.0-R1"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  try {
    await once(hidden.stdout, "data");
    vi.mocked(spawn).mockClear();
    const run = install();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled(), { timeout: 30_000 });
    await updates.cancel("museAgent");
    await run;
    expect(spawn).toHaveBeenCalledOnce();
    expect(existsSync(lock)).toBe(true);
    expect(hidden.exitCode).toBeNull();
  } finally {
    hidden.kill();
  }
}, 60_000);
