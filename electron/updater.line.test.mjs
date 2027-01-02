import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { launch } from "./testing/updater.mjs";
import { createUpdaterCoordinator } from "./updater-coordinator.mjs";

const FIRST = "1.0.193";
const NEXT = "1.0.194";
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers({ now: 1_750_000_000_000 }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function ready(platform = "win32") {
  const versions = { "orbit-releases": FIRST };
  const clock = { Date, setTimeout, clearTimeout, setInterval, clearInterval };
  const h = launch({ after: onTestFinished }, { platform, versions, clock });
  h.api.registerUpdaterIpc();
  await advance(15_000);
  expect(h.api.updaterBridge.state().status).toBe("downloaded");
  return { ...h, versions, click: () => h.ipc.get("update:install")(), bridge: h.api.updaterBridge };
}

const lines = {
  good: { within: 1_000, set: () => {} },
  gone: { within: 1_000, set: (h) => { h.versions["orbit-releases"] = new Error("net::ERR_INTERNET_DISCONNECTED"); } },
  newer: { within: 1_000, set: (h) => { h.versions["orbit-releases"] = NEXT; } },
  slow: { within: 3_500, set: (h) => { h.updater.checkHold = new Promise((resolve) => { h.answer = resolve; }); } },
  silent: { within: 3_500, set: (h) => { h.updater.checkHold = new Promise(() => {}); } },
};

for (const [name, line] of Object.entries(lines)) {
  for (const where of ["PC", "phone"]) {
    it(`A: restart from the ${where} starts in time when GitHub is ${name}`, async () => {
      const h = await ready();
      line.set(h);
      void (where === "PC" ? h.click() : h.bridge.install());
      expect(h.bridge.state().status).toBe("installing");
      await advance(line.within);
      h.answer?.();
      await advance();
      expect(h.quits).toEqual(["quit"]);
      expect(h.updater.downloads).toEqual([FIRST]);
      expect(h.states).not.toContain("error");
    });
  }
}

it("C: presses from PC and phone mixed on a slow line give one restart", async () => {
  const h = await ready();
  lines.slow.set(h);
  void h.click();
  void h.bridge.install();
  await advance(1_000);
  void h.click();
  void h.bridge.install();
  await advance(5_000);
  h.answer();
  await advance(20_000);
  expect(h.quits).toEqual(["quit"]);
});

it("D: macOS refusing the installer after a silent GitHub still brings the person back", async () => {
  const h = await ready("darwin");
  lines.silent.set(h);
  void h.bridge.install();
  await advance(3_500);
  expect(h.api.consumePendingUpdateInstall()).toBe(true);
  expect(h.api.applyPendingUpdateInstall()).toBe(true);
  h.updater.nativeUpdater.emit("error", new Error("No update available, can't quit and install"));
  await advance(1_000);
  expect(h.relaunches).toEqual(["relaunch"]);
});

function bare(fileThere) {
  const updater = new EventEmitter();
  updater.on("error", () => {});
  const states = [];
  let quits = 0;
  const coordinator = createUpdaterCoordinator(updater, (s) => states.push(s), {
    quitForInstall: () => { quits += 1; },
    hasDownloadedFile: () => fileThere.value,
    schedule: () => {},
  });
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
  updater.downloadUpdate = async () => {
    updater.emit("update-downloaded", { version: "2.0.0", downloadedFile: "x.exe" });
    return ["x.exe"];
  };
  return { updater, coordinator, states, quits: () => quits };
}

it("D: a staged file gone missing with a silent GitHub ends in one sentence, no restart, no hang", async () => {
  const file = { value: true };
  const h = bare(file);
  await h.coordinator.download();
  file.value = false;
  h.updater.checkForUpdates = () => new Promise(() => {});
  void h.coordinator.install();
  await advance(10_000);
  expect(h.quits()).toBe(0);
  expect(h.states.at(-1)).toMatchObject({ status: "error" });
  expect(String(h.states.at(-1).message)).toMatch(/\w+ \w+/);
});

it("D: an installer that fails to start while GitHub stays silent shows an error, not Restarting", async () => {
  const h = bare({ value: true });
  await h.coordinator.download();
  h.updater.checkForUpdates = () => new Promise(() => {});
  void h.coordinator.install();
  await advance(3_500);
  expect(h.quits()).toBe(1);
  h.updater.emit("error", new Error("spawn EACCES"));
  await advance(1_000);
  expect(h.states.at(-1)).toMatchObject({ status: "error" });
});
