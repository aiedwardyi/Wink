import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ProviderSnapshot } from "./contracts.ts";
import { ProviderUpdates, removeHalf } from "./provider-updates.ts";
import { testHome } from "./testing/test-home.ts";
import { updateNotes } from "./update-notes.ts";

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
