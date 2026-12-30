import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { completeQuitAfterCleanup } from "./app-quit.mjs";
import { deferred, launch } from "./testing/updater.mjs";

const FIRST = "1.0.193";
const NEXT = "1.0.194";
const MINUTE = 60_000;
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function open(beforeUpdate, platform = "win32") {
  const versions = { "orbit-releases": FIRST };
  const clock = { Date, setTimeout, clearTimeout, setInterval, clearInterval };
  const h = launch({ after: onTestFinished }, { platform, versions, beforeUpdate, clock });
  h.api.registerUpdaterIpc();
  const click = () => h.ipc.get("update:install")();
  return { ...h, versions, click, bridge: h.api.updaterBridge };
}

async function ready(beforeUpdate, platform = "win32") {
  const h = open(beforeUpdate, platform);
  await advance(15_000);
  expect(h.status()).toBe("downloaded");
  return h;
}

async function held() {
  const gate = deferred();
  const save = vi.fn(() => gate.promise);
  const h = await ready(save);
  expect(save).not.toHaveBeenCalled();
  return { ...h, save, release: gate.resolve };
}

async function saving(h) {
  expect(h.status()).toBe("installing");
  expect(h.states.at(-1)).toBe("installing");
  await advance();
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(h.status()).toBe("installing");
  expect(h.quits).toEqual([]);
}

it("Restart in the window or Settings shows Restarting at once and waits for one backup, even with a second click", async () => {
  const h = await held();
  const first = h.click();
  await saving(h);

  const second = h.bridge.install();
  await advance();
  expect(h.quits).toEqual([]);

  h.release();
  await Promise.all([first, second]);
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(h.quits).toEqual(["quit"]);
  expect(h.api.consumePendingUpdateInstall()).toBe(true);
});

it("Restart from a phone or browser waits for just one backup even when a newer release goes live", async () => {
  const h = await held();
  h.versions["orbit-releases"] = NEXT;

  const restart = h.bridge.install();
  await saving(h);

  h.release();
  await restart;
  expect(h.updater.downloads).toEqual([FIRST, NEXT]);
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(h.quits).toEqual(["quit"]);
  expect(h.api.consumePendingUpdateInstall()).toBe(true);
});

it("Restart goes ahead when the backup fails", async () => {
  const save = vi.fn(async () => {
    throw new Error("the disk is full");
  });
  const h = await ready(save);

  const restart = h.bridge.install();
  await advance();

  expect(save).toHaveBeenCalledTimes(1);
  expect(h.quits).toEqual(["quit"]);
  expect(h.api.consumePendingUpdateInstall()).toBe(true);
  await restart;
});

it("Restart waits up to two minutes for a backup and does not restart again when it finishes late", async () => {
  const h = await held();
  const restart = h.click();
  await saving(h);

  await advance(2 * MINUTE - 1);
  expect(h.quits).toEqual([]);
  await advance(1);
  expect(h.quits).toEqual(["quit"]);
  expect(h.api.consumePendingUpdateInstall()).toBe(true);

  h.release();
  await restart;
  await advance();
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(h.quits).toEqual(["quit"]);
});

it.each([
  ["the ten-minute check", async (h) => {
    await advance(9 * MINUTE + 30_000);
    return () => advance(MINUTE);
  }],
  ["a check from before the click", async (h) => {
    const slow = deferred();
    h.updater.checkHold = slow.promise;
    const check = h.bridge.check();
    h.updater.checkHold = null;
    return () => {
      slow.resolve();
      return check;
    };
  }],
])("Restart goes ahead when %s fails while the backup is being saved", async (_name, begin) => {
  const h = await held();
  const fail = await begin(h);
  const restart = h.click();
  await saving(h);

  h.versions["orbit-releases"] = new Error("net::ERR_INTERNET_DISCONNECTED");
  await fail();
  expect(h.status()).toBe("installing");

  h.release();
  await restart;
  expect(h.quits).toEqual(["quit"]);
  expect(h.api.consumePendingUpdateInstall()).toBe(true);
  expect(h.states).not.toContain("error");
});

it("The old Wink opens again only when the installer cannot start, never after Quit", () => {
  function finish(pendingUpdateInstall, install) {
    const calls = [];
    const actions = {
      pendingUpdateInstall,
      quitAndInstall() {
        calls.push("install");
        return install();
      },
      relaunch() {
        calls.push("relaunch");
      },
      quit() {
        calls.push("quit");
      },
    };
    completeQuitAfterCleanup(actions);
    return calls;
  }

  const missing = () => {
    throw new Error("installer missing");
  };
  const reopen = ["install", "relaunch", "quit"];
  expect(finish(false, () => false)).toEqual(["quit"]);
  expect(finish(true, () => true)).toEqual(["install"]);
  expect.soft(finish(true, () => false)).toEqual(reopen);
  expect(finish(true, missing)).toEqual(reopen);
});

it("Wink opens again when macOS reports after Restart that it cannot start the installer", async () => {
  const h = await ready(undefined, "darwin");
  await h.bridge.install();
  expect(h.api.consumePendingUpdateInstall()).toBe(true);
  expect(h.api.applyPendingUpdateInstall()).toBe(true);
  expect(h.relaunches).toEqual([]);

  h.updater.nativeUpdater.emit("error", new Error("No update available, can't quit and install"));
  await advance();

  expect(h.relaunches).toEqual(["relaunch"]);
  expect(h.quits).toEqual(["quit", "quit"]);
});

function background() {
  const h = open();
  const download = vi.spyOn(h.updater, "downloadUpdate");
  return { ...h, download };
}

async function offered(h) {
  for (const ms of [15_000, 20 * MINUTE]) {
    await advance(ms);
    expect(h.download).toHaveBeenCalledTimes(1);
    expect(h.bridge.state()).toMatchObject({ status: "available", version: FIRST, background: false });
    expect(h.states).not.toContain("error");
  }
}

it("A damaged download stays offered without downloading again until the person presses Download", async () => {
  const h = background();
  h.download.mockRejectedValueOnce(new Error("sha512 checksum mismatch"));

  await offered(h);
  await h.bridge.download();

  expect(h.download).toHaveBeenCalledTimes(2);
  expect(h.bridge.state()).toMatchObject({ status: "downloaded", version: FIRST, background: false });
});

it("After a full drive Wink leaves that release alone but downloads a newer one by itself", async () => {
  const h = background();
  const error = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  h.download.mockImplementationOnce(async () => {
    h.updater.emit("error", error);
    throw error;
  });

  await offered(h);
  h.versions["orbit-releases"] = NEXT;
  await advance(10 * MINUTE);

  expect(h.download).toHaveBeenCalledTimes(2);
  expect(h.updater.downloads).toEqual([NEXT]);
  expect(h.bridge.state()).toMatchObject({ status: "downloaded", version: NEXT, background: true });
});

it("Check offers the newer release after the drive filled up both in the background and on Restart", async () => {
  const h = await ready();
  h.versions["orbit-releases"] = NEXT;
  const full = () => new Error("ENOSPC: no space left on device");
  const download = vi.spyOn(h.updater, "downloadUpdate").mockRejectedValueOnce(full()).mockRejectedValueOnce(full());
  await advance(10 * MINUTE);
  expect(h.bridge.state()).toMatchObject({ status: "downloaded", version: FIRST });
  await h.click();
  expect(h.status()).toBe("error");

  await advance(10 * MINUTE);
  await h.bridge.check();
  expect(download).toHaveBeenCalledTimes(2);
  expect(h.bridge.state()).toMatchObject({ status: "available", version: NEXT, background: false });
  await h.bridge.download();
  expect(h.updater.downloads).toEqual([FIRST, NEXT]);
});

it("A lost connection gets a quiet retry and the update is ready when the connection returns", async () => {
  const h = background();
  h.download.mockRejectedValueOnce(new Error("net::ERR_INTERNET_DISCONNECTED"));

  await advance(15_000);
  expect(h.download).toHaveBeenCalledTimes(1);
  expect(h.bridge.state()).toMatchObject({ status: "available", version: FIRST, background: true });

  await advance(MINUTE);
  expect(h.download).toHaveBeenCalledTimes(2);
  expect(h.bridge.state()).toMatchObject({ status: "downloaded", version: FIRST, background: true });
  expect(h.states).not.toContain("error");
});
