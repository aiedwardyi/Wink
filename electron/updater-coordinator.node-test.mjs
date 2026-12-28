import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createUpdaterCoordinator, isNewerVersion } from "./updater-coordinator.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness(options = {}) {
  const updater = new EventEmitter();
  // electron-updater has its own error listener; model that without routing it.
  updater.on("error", () => {});
  let state = { status: "idle" };
  const states = [];
  const coordinator = createUpdaterCoordinator(updater, (patch) => {
    state = { ...state, ...patch };
    states.push({ ...state });
  }, options);
  return { updater, coordinator, states, getState: () => state };
}

function errorStates(states) {
  return states.filter((entry) => entry.status === "error");
}

test("automatic check rejection is handled and returns to idle", async () => {
  const { updater, coordinator, getState } = harness();
  updater.checkForUpdates = () => Promise.reject(new Error("offline"));

  await assert.doesNotReject(coordinator.check());

  assert.equal(getState().status, "idle");
});

test("manual check rejection is handled as a user-visible error", async () => {
  const { updater, coordinator, getState } = harness();
  updater.checkForUpdates = () => Promise.reject(new Error("feed failed"));

  await assert.doesNotReject(coordinator.check(true));

  assert.deepEqual(getState(), { status: "error", message: "feed failed" });
});

test("download rejection is handled as a user-visible error", async () => {
  const { updater, coordinator, getState } = harness();
  updater.downloadUpdate = () => Promise.reject(new Error("download failed"));

  await assert.doesNotReject(coordinator.download());

  assert.deepEqual(getState(), { status: "error", message: "download failed" });
});

test("synchronous check and download throws are handled", async () => {
  const { updater, coordinator, getState } = harness();
  updater.checkForUpdates = () => {
    throw new Error("check threw");
  };

  await assert.doesNotReject(coordinator.check(true));
  assert.deepEqual(getState(), { status: "error", message: "check threw" });

  updater.downloadUpdate = () => {
    throw new Error("download threw");
  };

  await assert.doesNotReject(coordinator.download());
  assert.deepEqual(getState(), { status: "error", message: "download threw" });
});

test("a concurrent background check cannot downgrade a manual check", async () => {
  const { updater, coordinator, getState } = harness();
  const pending = deferred();
  let calls = 0;
  updater.checkForUpdates = () => {
    calls += 1;
    return pending.promise;
  };

  const manual = coordinator.check(true);
  const background = coordinator.check();
  assert.strictEqual(background, manual);
  assert.equal(calls, 1);

  pending.reject(new Error("manual failure"));
  await manual;

  assert.deepEqual(getState(), { status: "error", message: "manual failure" });
});

test("a manual request during a background check preserves user-visible errors", async () => {
  const { updater, coordinator, getState } = harness();
  const pending = deferred();
  let calls = 0;
  updater.checkForUpdates = () => {
    calls += 1;
    return pending.promise;
  };

  const background = coordinator.check();
  const manual = coordinator.check(true);
  assert.strictEqual(manual, background);
  assert.equal(calls, 1);

  pending.reject(new Error("background request failed"));
  await background;

  assert.deepEqual(getState(), { status: "error", message: "background request failed" });
});

test("download reports downloading before the first progress event", async () => {
  const { updater, coordinator, getState, states } = harness();
  const pending = deferred();
  // a real transfer stays silent until bytes arrive; the button must not wait
  updater.downloadUpdate = () => pending.promise;

  const download = coordinator.download();
  assert.deepEqual(getState(), { status: "downloading" });
  assert.equal(states[0].status, "downloading");

  updater.emit("download-progress", { percent: 12 });
  assert.deepEqual(getState(), { status: "downloading", percent: 12 });

  pending.resolve();
  await download;
});

test("downloaded waits for native staging to finish before becoming actionable", async () => {
  const { updater, coordinator, getState } = harness();
  const pending = deferred();
  updater.downloadUpdate = () => pending.promise;

  const download = coordinator.download();
  updater.emit("update-downloaded", { version: "2.0.0" });
  assert.deepEqual(getState(), { status: "downloading" });

  pending.resolve(["update.zip"]);
  await download;
  assert.deepEqual(getState(), { status: "downloaded", version: "2.0.0" });
});

test("an asynchronous native install error escapes the restarting spinner", async () => {
  const { updater, coordinator, getState, states } = harness();
  const error = new Error("native staging failed");
  updater.quitAndInstall = () => updater.emit("error", error);

  await coordinator.install();

  assert.deepEqual(getState(), { status: "error", message: "native staging failed" });
  assert.equal(errorStates(states).length, 1);
});

test("a synchronous install failure becomes a user-visible error", async () => {
  const { updater, coordinator, getState } = harness();
  updater.quitAndInstall = () => {
    throw new Error("install threw");
  };

  await coordinator.install();

  assert.deepEqual(getState(), { status: "error", message: "install threw" });
});

test("install quits for cleanup instead of racing quitAndInstall", async () => {
  let quitCalls = 0;
  const { updater, coordinator, getState } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  let installCalls = 0;
  updater.quitAndInstall = () => {
    installCalls += 1;
  };

  await coordinator.install();

  assert.equal(quitCalls, 1);
  assert.equal(installCalls, 0);
  assert.equal(getState().status, "installing");
});

test("an active download state survives a later background check failure", async () => {
  const { updater, coordinator, getState } = harness();
  const downloadPending = deferred();
  const checkPending = deferred();
  updater.downloadUpdate = () => {
    updater.emit("download-progress", { percent: 42 });
    return downloadPending.promise;
  };

  const download = coordinator.download();
  await flush();
  assert.deepEqual(getState(), { status: "downloading", percent: 42 });

  updater.checkForUpdates = () => {
    updater.emit("checking-for-update");
    updater.emit("update-available", { version: "2.1.0" });
    updater.emit("update-not-available");
    return checkPending.promise;
  };

  const background = coordinator.check();
  checkPending.reject(new Error("background check failed"));
  await background;
  assert.deepEqual(getState(), { status: "downloading", percent: 42 });

  downloadPending.resolve();
  await download;
});

test("a download error remains authoritative after a later background failure", async () => {
  const { updater, coordinator, getState } = harness();
  const downloadPending = deferred();
  const checkPending = deferred();
  updater.downloadUpdate = () => {
    updater.emit("download-progress", { percent: 75 });
    return downloadPending.promise;
  };

  const download = coordinator.download();
  await flush();
  updater.checkForUpdates = () => checkPending.promise;
  const background = coordinator.check();

  const downloadError = new Error("download failed first");
  downloadPending.reject(downloadError);
  await download;
  assert.deepEqual(getState(), {
    status: "error",
    percent: 75,
    message: "download failed first",
  });

  updater.emit("checking-for-update");
  updater.emit("update-available", { version: "2.1.0" });
  updater.emit("update-not-available");
  checkPending.reject(new Error("background check failed later"));
  await background;

  assert.deepEqual(getState(), {
    status: "error",
    percent: 75,
    message: "download failed first",
  });
});

test("a background failure stays silent before a later download failure", async () => {
  const { updater, coordinator, getState, states } = harness();
  const downloadPending = deferred();
  const checkPending = deferred();
  updater.checkForUpdates = () => checkPending.promise;
  updater.downloadUpdate = () => {
    updater.emit("download-progress", { percent: 18 });
    return downloadPending.promise;
  };

  const background = coordinator.check();
  const download = coordinator.download();

  updater.emit("checking-for-update");
  updater.emit("update-available", { version: "2.1.0" });
  updater.emit("update-not-available");
  checkPending.reject(new Error("background check failed first"));
  await background;
  await flush();
  assert.deepEqual(getState(), { status: "downloading", percent: 18 });
  assert.equal(errorStates(states).length, 0);

  const downloadError = new Error("download failed later");
  downloadPending.reject(downloadError);
  await download;

  assert.deepEqual(getState(), {
    status: "error",
    percent: 18,
    message: "download failed later",
  });
});

test("available, not-available, progress, and downloaded events preserve success behavior", async () => {
  const available = harness();
  available.updater.checkForUpdates = () => {
    available.updater.emit("checking-for-update");
    queueMicrotask(() => available.updater.emit("update-available", { version: "2.0.0" }));
    return Promise.resolve({ isUpdateAvailable: true });
  };
  await available.coordinator.check(true);
  assert.equal(available.getState().status, "available");
  assert.equal(available.getState().version, "2.0.0");

  available.updater.downloadUpdate = () => {
    available.updater.emit("download-progress", { percent: 42.4 });
    return Promise.resolve().then(() => {
      available.updater.emit("update-downloaded", { version: "2.0.0" });
      return ["update.zip"];
    });
  };
  await available.coordinator.download();
  assert.deepEqual(available.getState(), {
    status: "downloaded",
    version: "2.0.0",
    message: undefined,
    percent: 42,
  });

  const notAvailable = harness();
  notAvailable.updater.checkForUpdates = () => {
    notAvailable.updater.emit("checking-for-update");
    notAvailable.updater.emit("update-not-available");
    return Promise.resolve({ isUpdateAvailable: false });
  };
  assert.equal(notAvailable.getState().checked, undefined);
  await notAvailable.coordinator.check();
  assert.equal(notAvailable.getState().status, "idle");
  assert.equal(notAvailable.getState().checked, true);
});

test("an updater error event and rejected promise produce one deterministic state", async () => {
  const check = harness();
  const checkError = new Error("check failed once");
  check.updater.checkForUpdates = () =>
    Promise.reject(checkError).catch((error) => {
      check.updater.emit("error", error);
      throw error;
    });

  await check.coordinator.check(true);
  assert.equal(errorStates(check.states).length, 1);
  assert.deepEqual(check.getState(), { status: "error", message: "check failed once" });

  const download = harness();
  const downloadError = new Error("download failed once");
  download.updater.downloadUpdate = () =>
    Promise.reject(downloadError).catch((error) => {
      download.updater.emit("error", error);
      throw error;
    });

  await download.coordinator.download();
  assert.equal(errorStates(download.states).length, 1);
  assert.deepEqual(download.getState(), { status: "error", message: "download failed once" });
});

function releaseFeed(updater, initialVersion) {
  const feed = { live: initialVersion, cached: null, checks: 0, downloads: 0 };
  updater.checkForUpdates = () => {
    feed.checks += 1;
    feed.cached = feed.live;
    updater.emit("checking-for-update");
    updater.emit("update-available", { version: feed.live });
    return Promise.resolve({ isUpdateAvailable: true, updateInfo: { version: feed.live } });
  };
  updater.downloadUpdate = () => {
    feed.downloads += 1;
    updater.emit("update-downloaded", { version: feed.cached });
    return Promise.resolve([`${feed.cached}.exe`]);
  };
  return feed;
}

test("downloaded release survives same-version checks until a newer release appears", async () => {
  const { updater, coordinator, getState, states } = harness();
  const feed = releaseFeed(updater, "1.0.94");
  await coordinator.download();
  const downloaded = { status: "downloaded", version: "1.0.94" };
  assert.deepEqual(getState(), downloaded);
  states.length = 0;

  for (const manual of [false, true]) {
    await coordinator.check(manual);
    assert.deepEqual(getState(), downloaded);
    assert.ok(states.every((state) => state.status === "downloaded"));
  }
  updater.emit("checking-for-update");
  assert.deepEqual(getState(), downloaded);
  updater.emit("update-available", { version: "1.0.93" });
  assert.deepEqual(getState(), downloaded);
  updater.emit("update-available", {});
  assert.deepEqual(getState(), downloaded);
  updater.emit("update-not-available");
  assert.deepEqual(getState(), downloaded);

  feed.live = "1.0.95";
  await coordinator.check();
  assert.deepEqual(getState(), { status: "available", version: "1.0.95", message: undefined });
  assert.equal(feed.downloads, 1);
});

test("Try again after a failed manual check returns to the downloaded release", async () => {
  const { updater, coordinator, getState } = harness();
  const feed = releaseFeed(updater, "1.0.94");
  await coordinator.download();
  const check = updater.checkForUpdates;
  updater.checkForUpdates = () => Promise.reject(new Error("offline"));
  await coordinator.check(true);
  assert.equal(getState().status, "error");

  updater.checkForUpdates = check;
  await coordinator.check(true);
  assert.equal(getState().status, "downloaded");
  assert.equal(getState().version, "1.0.94");

  updater.checkForUpdates = () => Promise.reject(new Error("offline"));
  await coordinator.check(true);
  updater.checkForUpdates = check;
  feed.live = "1.0.95";
  await coordinator.check(true);
  assert.deepEqual(getState(), { status: "available", version: "1.0.95", message: undefined });
});

test("Try again does not bring back a withdrawn release", async () => {
  const { updater, coordinator, getState } = harness();
  const feed = versionedFeed(updater, "1.0.97", "1.0.98");
  await coordinator.download();
  feed.live = "1.0.97";
  await coordinator.download();
  updater.checkForUpdates = () => Promise.reject(new Error("offline"));
  await coordinator.check(true);
  updater.checkForUpdates = () => {
    updater.emit("checking-for-update");
    updater.emit("update-not-available");
    return Promise.resolve({ isUpdateAvailable: false, updateInfo: { version: feed.live } });
  };
  await coordinator.check(true);
  assert.equal(getState().status, "idle");
});

for (const failure of ["event", "rejection"]) {
  test(`downloaded release survives a background check ${failure}`, async () => {
    const { updater, coordinator, getState, states } = harness();
    releaseFeed(updater, "1.0.94");
    await coordinator.download();
    states.length = 0;
    updater.checkForUpdates = () => {
      updater.emit("checking-for-update");
      const error = new Error("offline");
      if (failure === "event") updater.emit("error", error);
      return Promise.reject(error);
    };

    await assert.doesNotReject(coordinator.check());

    assert.deepEqual(getState(), { status: "downloaded", version: "1.0.94" });
    assert.ok(states.every((state) => state.status === "downloaded"));
  });
}

test("download re-checks so a stale check still gets the newest release", async () => {
  const { updater, coordinator, getState } = harness();
  const feed = releaseFeed(updater, "1.0.93");
  await coordinator.check(true);
  assert.deepEqual(getState(), { status: "available", version: "1.0.93", message: undefined });

  feed.live = "1.0.94";
  await coordinator.download();

  assert.equal(feed.checks, 2);
  assert.equal(getState().status, "downloaded");
  assert.equal(getState().version, "1.0.94");
});

test("download falls back to the cached release when the re-check fails", async () => {
  const { updater, coordinator, getState, states } = harness();
  const feed = releaseFeed(updater, "1.0.93");
  await coordinator.check(true);

  const checkError = new Error("feed offline");
  updater.checkForUpdates = () => {
    updater.emit("error", checkError);
    return Promise.reject(checkError);
  };
  await coordinator.download();

  assert.equal(errorStates(states).length, 0);
  assert.equal(feed.downloads, 1);
  assert.equal(getState().status, "downloaded");
  assert.equal(getState().version, "1.0.93");
});

test("install downloads and installs a newer release that went live", async () => {
  let quitCalls = 0;
  const { updater, coordinator, getState, states } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  const feed = releaseFeed(updater, "1.0.93");
  await coordinator.check(true);
  await coordinator.download();
  assert.equal(getState().version, "1.0.93");

  feed.live = "1.0.94";
  await coordinator.install();

  assert.equal(feed.downloads, 2);
  assert.equal(quitCalls, 1);
  assert.deepEqual(getState(), { status: "installing", version: "1.0.94", message: undefined });
  assert.ok(states.some((entry) => entry.status === "downloaded" && entry.version === "1.0.94"));
});

test("install keeps the downloaded release when nothing newer is live", async () => {
  let quitCalls = 0;
  const { updater, coordinator } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  const feed = releaseFeed(updater, "1.0.94");
  await coordinator.check(true);
  await coordinator.download();

  await coordinator.install();

  assert.equal(feed.downloads, 1);
  assert.equal(quitCalls, 1);
});

test("install falls back to the downloaded release when the re-check fails", async () => {
  let quitCalls = 0;
  const { updater, coordinator, getState, states } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  releaseFeed(updater, "1.0.94");
  await coordinator.check(true);
  await coordinator.download();

  const checkError = new Error("feed offline");
  updater.checkForUpdates = () => {
    updater.emit("error", checkError);
    return Promise.reject(checkError);
  };
  await coordinator.install();

  assert.equal(quitCalls, 1);
  assert.equal(getState().status, "installing");
  assert.equal(errorStates(states).length, 0);
});

// Models electron-updater: a no-update answer still leaves the last offered release cached.
function versionedFeed(updater, current, initialVersion) {
  const feed = { live: initialVersion, cached: null, downloads: [] };
  updater.checkForUpdates = () => {
    const isUpdateAvailable = isNewerVersion(feed.live, current);
    if (isUpdateAvailable) feed.cached = feed.live;
    return Promise.resolve({ isUpdateAvailable, updateInfo: { version: feed.live } });
  };
  updater.downloadUpdate = () => {
    feed.downloads.push(feed.cached);
    updater.emit("update-downloaded", { version: feed.cached });
    return Promise.resolve([`${feed.cached}.exe`]);
  };
  return feed;
}

test("a withdrawn release is neither downloaded nor installed", async () => {
  let quitCalls = 0;
  const { updater, coordinator, getState } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  const feed = versionedFeed(updater, "1.0.97", "1.0.98");
  await coordinator.check(true);

  feed.live = "1.0.97";
  await coordinator.download();
  assert.deepEqual(feed.downloads, []);
  assert.equal(getState().status, "idle");

  feed.live = "1.0.98";
  await coordinator.download();
  feed.live = "1.0.97";
  await coordinator.install();

  assert.deepEqual(feed.downloads, ["1.0.98"]);
  assert.equal(quitCalls, 0);
  assert.equal(getState().status, "idle");
});

for (const withdrawnBy of ["download", "install"]) {
  test(`a release withdrawn during ${withdrawnBy} stays withdrawn through later offline checks`, async () => {
    let quitCalls = 0;
    const { updater, coordinator, getState } = harness({
      quitForInstall: () => {
        quitCalls += 1;
      },
    });
    const feed = versionedFeed(updater, "1.0.97", "1.0.98");
    await coordinator.download();
    assert.deepEqual(getState(), { status: "downloaded", version: "1.0.98" });

    feed.live = "1.0.97";
    await coordinator[withdrawnBy]();
    assert.equal(getState().status, "idle");

    const offline = new Error("feed offline");
    updater.checkForUpdates = () => {
      updater.emit("error", offline);
      return Promise.reject(offline);
    };
    await coordinator.check();
    assert.equal(getState().status, "idle");
    await coordinator.install();

    assert.equal(quitCalls, 0);
    assert.equal(getState().status, "idle");
    assert.deepEqual(feed.downloads, ["1.0.98"]);
  });
}

for (const withdrawnBy of ["download", "install"]) {
  test(`a release withdrawn during ${withdrawnBy} still counts as a completed check`, async () => {
    const { updater, coordinator, getState } = harness({ quitForInstall: () => {} });
    const feed = versionedFeed(updater, "1.0.97", "1.0.98");
    await coordinator.download();
    feed.live = "1.0.97";
    await coordinator[withdrawnBy]();
    assert.equal(getState().status, "idle");
    assert.equal(getState().checked, true);
  });
}

test("dropping the staged release for a channel switch is not a completed check", async () => {
  const { updater, coordinator, getState } = harness();
  versionedFeed(updater, "1.0.97", "1.0.98");
  await coordinator.download();
  assert.equal(coordinator.reset(), true);
  assert.equal(getState().status, "idle");
  assert.equal(getState().checked, undefined);
});

test("an older release never replaces the staged one", async () => {
  let quitCalls = 0;
  const { updater, coordinator, getState } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  const feed = versionedFeed(updater, "1.0.97", "1.0.99");
  await coordinator.download();

  feed.live = "1.0.98";
  await coordinator.download();
  assert.deepEqual(getState(), { status: "downloaded", version: "1.0.99" });
  await coordinator.install();

  assert.deepEqual(feed.downloads, ["1.0.99"]);
  assert.equal(quitCalls, 1);
});

test("reset swaps a downloaded dev build for the stable release before quitting", async () => {
  let quitCalls = 0;
  const { updater, coordinator, getState } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  const feed = versionedFeed(updater, "1.0.193-dev.5", "1.0.193-dev.7");
  await coordinator.download();
  assert.deepEqual(getState(), { status: "downloaded", version: "1.0.193-dev.7" });

  // Back on the stable feed with downgrades allowed, the older release is the update.
  updater.checkForUpdates = () => {
    feed.cached = "1.0.192";
    return Promise.resolve({ isUpdateAvailable: true, updateInfo: { version: "1.0.192" } });
  };
  assert.equal(coordinator.reset(), true);
  assert.equal(getState().status, "idle");
  await coordinator.install();

  assert.deepEqual(feed.downloads, ["1.0.193-dev.7", "1.0.192"]);
  assert.equal(quitCalls, 1);
  assert.equal(getState().status, "installing");
  assert.equal(getState().version, "1.0.192");
});

test("reset refuses while a download or install runs", async () => {
  const { updater, coordinator, getState } = harness({ quitForInstall: () => {} });
  const pending = deferred();
  updater.checkForUpdates = () => Promise.resolve({ isUpdateAvailable: true, updateInfo: { version: "1.0.193-dev.7" } });
  updater.downloadUpdate = () => {
    updater.emit("update-downloaded", { version: "1.0.193-dev.7" });
    return pending.promise;
  };

  const download = coordinator.download();
  assert.equal(coordinator.reset(), false);
  assert.equal(getState().status, "downloading");
  pending.resolve([]);
  await download;
  assert.deepEqual(getState(), { status: "downloaded", version: "1.0.193-dev.7" });

  const install = coordinator.install();
  assert.equal(coordinator.reset(), false);
  await install;
  assert.equal(coordinator.reset(), false);
  assert.equal(getState().status, "installing");
});

test("after reset an unreachable feed never installs the dropped build", async () => {
  let quitCalls = 0;
  const { updater, coordinator, getState } = harness({
    quitForInstall: () => {
      quitCalls += 1;
    },
  });
  versionedFeed(updater, "1.0.193-dev.5", "1.0.193-dev.7");
  await coordinator.download();
  assert.equal(coordinator.reset(), true);

  const offline = new Error("feed offline");
  updater.checkForUpdates = () => {
    updater.emit("error", offline);
    return Promise.reject(offline);
  };
  await coordinator.install();

  assert.equal(quitCalls, 0);
  assert.equal(getState().status, "idle");
});

test("compares release versions numerically", () => {
  assert.equal(isNewerVersion("1.0.100", "1.0.99"), true);
  assert.equal(isNewerVersion("1.0.98", "1.0.99"), false);
  assert.equal(isNewerVersion("1.0.99", "1.0.99"), false);
  assert.equal(isNewerVersion("1.1.0", "1.1.0-beta.2"), true);
  assert.equal(isNewerVersion("1.1.0-beta.10", "1.1.0-beta.2"), true);
  assert.equal(isNewerVersion("1.0.98", null), true);
});

const MINUTE = 60_000;

function timedHarness() {
  const timers = [];
  let now = 0;
  const h = harness({
    now: () => now,
    schedule: (fn, ms) => timers.push({ fn, ms }),
  });
  return { ...h, timers, advance: (ms) => void (now += ms) };
}

test("background transient failure stays silent and retries after 1, 5, 15 minutes", async () => {
  const { updater, coordinator, states, timers } = timedHarness();
  updater.checkForUpdates = () => Promise.reject(new Error('504 "method: GET" Data: <html>'));

  for (let i = 0; i < 4; i += 1) await coordinator.check();

  assert.deepEqual(errorStates(states), []);
  assert.deepEqual(timers.map((timer) => timer.ms), [1 * MINUTE, 5 * MINUTE, 15 * MINUTE]);
});

test("a successful check resets the retry ladder", async () => {
  const { updater, coordinator, timers } = timedHarness();
  updater.checkForUpdates = () => Promise.reject(new Error("read ECONNRESET"));
  await coordinator.check();
  updater.checkForUpdates = () => Promise.resolve({ isUpdateAvailable: false });
  await coordinator.check();
  updater.checkForUpdates = () => Promise.reject(new Error("read ECONNRESET"));
  await coordinator.check();

  assert.deepEqual(timers.map((timer) => timer.ms), [1 * MINUTE, 1 * MINUTE]);
});

test("background non-transient failure neither retries nor surfaces", async () => {
  const { updater, coordinator, states, timers } = timedHarness();
  updater.checkForUpdates = () => Promise.reject(new Error("sha512 checksum mismatch"));

  await coordinator.check();

  assert.deepEqual(errorStates(states), []);
  assert.deepEqual(timers, []);
});

test("a transient failure persisting 24 hours surfaces", async () => {
  const { updater, coordinator, getState, advance } = timedHarness();
  updater.checkForUpdates = () => Promise.reject(new Error("getaddrinfo ENOTFOUND github.com"));

  await coordinator.check();
  advance(23 * 60 * MINUTE);
  await coordinator.check();
  assert.equal(getState().status, "idle");

  advance(60 * MINUTE);
  await coordinator.check();
  assert.equal(getState().status, "error");
});

function backgroundFeed(h, version) {
  h.updater.checkForUpdates = () => {
    h.updater.emit("checking-for-update");
    h.updater.emit("update-available", { version });
    return Promise.resolve({ isUpdateAvailable: true, updateInfo: { version } });
  };
  h.updater.downloadUpdate = () => {
    h.updater.emit("download-progress", { percent: 50 });
    h.updater.emit("update-downloaded", { version });
    return Promise.resolve(["update.exe"]);
  };
}

test("background: a found release downloads quietly and surfaces only once ready", async () => {
  const h = harness({ background: true });
  backgroundFeed(h, "2.0.0");

  await h.coordinator.check();
  await h.coordinator.download(true);

  const loud = h.states.filter((s) => (s.status === "available" || s.status === "downloading") && !s.background);
  assert.deepEqual(loud, []);
  assert.deepEqual(h.getState(), { status: "downloaded", version: "2.0.0", background: true, message: undefined, percent: 50 });
});

test("background: a newer release replaces the ready one without hiding it", async () => {
  const h = harness({ background: true });
  backgroundFeed(h, "2.0.0");
  await h.coordinator.check();
  await h.coordinator.download(true);
  const before = h.states.length;

  backgroundFeed(h, "2.0.1");
  await h.coordinator.check();
  await h.coordinator.download(true);

  const after = h.states.slice(before).filter((s) => s.status !== "checking");
  assert.ok(after.every((s) => s.status === "downloaded"), JSON.stringify(after));
  assert.equal(h.getState().version, "2.0.1");
  assert.equal(h.getState().background, true);
});

test("background: Restart after a background download still quits to install", async () => {
  const quits = [];
  const h = harness({ background: true, quitForInstall: () => quits.push("quit") });
  backgroundFeed(h, "2.0.0");
  await h.coordinator.check();
  await h.coordinator.download(true);

  await h.coordinator.install();

  assert.deepEqual(quits, ["quit"]);
  assert.equal(h.getState().status, "installing");
});

test("background: a click joins a background download and shows its progress", async () => {
  const h = harness({ background: true });
  backgroundFeed(h, "2.0.0");
  const transfer = deferred();
  h.updater.downloadUpdate = () => transfer.promise.then(() => {
    h.updater.emit("download-progress", { percent: 80 });
    h.updater.emit("update-downloaded", { version: "2.0.0" });
    return ["update.exe"];
  });
  await h.coordinator.check();
  await flush();
  assert.equal(h.getState().status, "downloading");
  assert.equal(h.getState().background, true);

  const click = h.coordinator.download();
  assert.equal(h.getState().background, false);
  transfer.resolve();
  await click;

  assert.equal(h.getState().status, "downloaded");
  assert.equal(h.getState().background, false);
});

test("background: a failed background download falls back to Download, never an error", async () => {
  const failures = [];
  const h = harness({ background: true, onFailure: () => failures.push("failed") });
  backgroundFeed(h, "2.0.0");
  h.updater.downloadUpdate = () => Promise.reject(new Error("sha512 checksum mismatch"));

  await h.coordinator.check();
  await h.coordinator.download(true);

  assert.deepEqual(errorStates(h.states), []);
  assert.deepEqual(failures, []);
  assert.equal(h.getState().status, "available");
  assert.equal(h.getState().version, "2.0.0");
  assert.equal(h.getState().background, false);
});

test("background: an update macOS refuses after its download is offered with Download, never as ready", async () => {
  const h = harness({ background: true });
  backgroundFeed(h, "2.0.0");
  const refused = new Error("Code signature did not pass validation");
  h.updater.downloadUpdate = async () => {
    h.updater.emit("update-downloaded", { version: "2.0.0" });
    h.updater.emit("error", refused);
    throw refused;
  };

  await h.coordinator.check();
  await h.coordinator.download(true);

  assert.equal(h.states.some((entry) => entry.status === "downloaded"), false);
  assert.equal(h.getState().status, "available");
  assert.equal(h.getState().version, "2.0.0");

  await h.coordinator.download();
  assert.equal(h.getState().status, "error");
  await h.coordinator.check(true);
  assert.equal(h.states.some((entry) => entry.status === "downloaded"), false);
});

test("background: an offline background download stays quiet and retries", async () => {
  const retries = [];
  const h = harness({ background: true, schedule: (_run, ms) => retries.push(ms) });
  backgroundFeed(h, "2.0.0");
  h.updater.downloadUpdate = () => Promise.reject(new Error("net::ERR_INTERNET_DISCONNECTED"));

  await h.coordinator.check(true);
  await h.coordinator.download(true);

  assert.deepEqual(errorStates(h.states), []);
  assert.equal(h.getState().status, "available");
  assert.equal(h.getState().version, "2.0.0");
  assert.equal(h.getState().background, true);
  assert.deepEqual(retries, [60_000]);
});
