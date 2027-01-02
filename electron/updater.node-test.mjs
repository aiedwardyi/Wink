import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { runInNewContext } from "node:vm";

import { completeQuitAfterCleanup } from "./app-quit.mjs";
import { createCloseGuard } from "./close-guard.mjs";
import { translate } from "./i18n.mjs";
import * as updateChannel from "./update-channel.mjs";
import { EXE, deferred, launch } from "./testing/updater.mjs";
import { ERROR_SITES } from "../shared/error-report.mjs";

const TASK = {
  program: EXE,
  arguments: "--update-channel=stable",
  iconPath: EXE,
  iconIndex: 0,
  title: "Back to stable release",
  description: "Back to stable release",
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

const STARTUP = [
  "set autoDownload",
  "set autoInstallOnAppQuit",
  "set logger",
  "on checking-for-update",
  "on update-available",
  "on update-not-available",
  "on error",
  "on download-progress",
  "on update-downloaded",
];

test("a Windows PC that never chose a channel starts, checks and downloads the release in the background", async (t) => {
  const h = launch(t, { versions: { "orbit-releases": "1.0.193" } });
  assert.deepEqual(h.log, STARTUP);
  assert.deepEqual(h.timerList(), ["timeout 15000", "interval 600000"]);
  assert.deepEqual(h.tasks, []);
  assert.equal(fs.existsSync(path.join(h.userData, "update-channel.json")), false);

  h.timers[0].callback();
  await flush();
  h.timers[1].callback();
  await flush();
  // The second check finds nothing newer than the release already downloaded.
  assert.deepEqual(h.log.slice(STARTUP.length), ["checkForUpdates", "checkForUpdates", "downloadUpdate", "checkForUpdates"]);
  assert.deepEqual(h.probes, []);
  assert.deepEqual(h.updater.downloads, ["1.0.193"]);
  assert.equal(h.status(), "downloaded");
  assert.equal(h.api.updaterBridge.state().background, true);
});

test("a newer offer clears the last empty check even if its download goes offline", async (t) => {
  const versions = { "orbit-releases": "1.0.192" };
  const h = launch(t, { versions });
  const { updaterBridge } = h.api;
  await updaterBridge.check();
  assert.equal(updaterBridge.state().checked, true);

  versions["orbit-releases"] = "1.0.193";
  h.updater.downloadUpdate = () => Promise.reject(new Error("ECONNRESET"));
  await updaterBridge.check();
  await flush();
  assert.ok(!updaterBridge.state().checked);
  assert.equal(updaterBridge.state().status, "available");
  assert.equal(updaterBridge.state().version, "1.0.193");
});

test("updater failures report fixed code and site without the error", async (t) => {
  const h = launch(t);
  const reports = [];
  h.api.onUpdaterFailure((report) => reports.push(JSON.parse(JSON.stringify(report))));
  h.updater.checkForUpdates = () => { h.updater.emit("error", new Error("비밀 C:\\사용자\\민수\\비밀.txt secret-token")); };
  await h.api.updaterBridge.check(true);
  assert.deepEqual(reports, [{ process: "main", code: "UPDATE_FAILED", site: ERROR_SITES.updaterFailure }]);
});

test("a Mac ignores a channel file and never touches the jump list", async (t) => {
  const h = launch(t, { platform: "darwin", channelFile: "dev", versions: { "orbit-releases": "1.0.193" } });
  assert.deepEqual(h.timerList(), ["timeout 15000", "interval 600000"]);
  await h.api.switchUpdateChannel("stable");
  h.timers[0].callback();
  await flush();
  assert.deepEqual(h.log, [...STARTUP, "checkForUpdates", "checkForUpdates", "downloadUpdate"]);
  assert.deepEqual(h.tasks, []);
  assert.deepEqual(h.dialogs, []);
  assert.equal(updateChannel.readUpdateChannel(h.userData), "dev");
});

test("a Mac update is ready only once macOS has prepared it", async (t) => {
  const h = launch(t, { platform: "darwin", versions: { "orbit-releases": "1.0.193" } });
  h.updater._prepare = () => {};
  await h.api.updaterBridge.check();
  await flush();
  assert.deepEqual(h.updater.downloads, ["1.0.193"]);
  assert.equal(h.status(), "downloading");

  h.updater.nativeUpdater.emit("update-downloaded");
  await flush();
  assert.equal(h.status(), "downloaded");
  assert.equal(h.updater.nativeUpdater.listenerCount("error"), 1);
});

const BEFORE_QUIT = fs.readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n").match(/^app\.on\("before-quit", \(e\) => \{[\s\S]*?^}\);/m)[0];

for (const [answer, closes] of [["Close", true], ["Keep working", false]]) for (const when of ["while the feed is asked", "after it", "two minutes after it"]) {
  test(`Update pressed, then X with a helper at work, answered ${answer} ${when}`, async (t) => {
    t.after(() => mock.timers.reset());
    mock.timers.enable({ apis: ["setTimeout"] });
    const asked = deferred();
    const answered = deferred();
    // Per time Wink went away: whether the update is installed then.
    const gone = [];
    const quit = () => {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      runInNewContext(BEFORE_QUIT, { app: { on: (_name, run) => run(event), quit }, closeGuard: guard, isUpdateInstallPending: h.api.isUpdateInstallPending, startFreshRequested: false, signalQuitRequested: false });
      if (!event.defaultPrevented) gone.push(h.api.isUpdateInstallPending());
    };
    const h = launch(t, { versions: { "orbit-releases": "1.0.193" }, onQuit: quit });
    const guard = createCloseGuard({ platform: "win32", workerCount: () => 1, botBusy: () => false, confirm: () => answered.promise, keepUpdate: h.api.keepDownloadedUpdate, updateUnderway: h.api.updateUnderway });
    const close = () => guard.handleClose({ preventDefault() {} }, () => { void close(); quit(); });
    await h.api.updaterBridge.check();
    await flush();
    h.updater.checkHold = asked.promise;
    const pressed = h.api.updaterBridge.install();
    await flush();
    const closing = close();
    if (when !== "while the feed is asked") {
      asked.resolve();
      await pressed;
      assert.equal(h.status(), "installing");
      if (when !== "after it") mock.timers.tick(120_000);
    }
    answered.resolve(closes);
    await flush();
    asked.resolve();
    await Promise.all([pressed, closing]);
    assert.deepEqual(gone, closes ? [true] : []);
    if (closes) return;
    assert.equal(h.status(), "downloaded");
    await h.api.updaterBridge.install();
    assert.deepEqual(gone, [true]);
  });
}

test("a Mac update macOS refused is offered with Download, and a clicked one says it failed", async (t) => {
  const h = launch(t, { platform: "darwin", versions: { "orbit-releases": "1.0.193" } });
  h.updater._prepare = () => h.updater.nativeUpdater.emit("error", new Error("Code signature did not pass validation"));
  await h.api.updaterBridge.check();
  await flush();
  assert.equal(h.status(), "available");

  await h.api.updaterBridge.download();
  assert.equal(h.status(), "error");

  h.updater._prepare = () => h.updater.nativeUpdater.emit("update-downloaded");
  await h.api.updaterBridge.download();
  assert.equal(h.status(), "downloaded");
});

test("a Mac restart that macOS cannot finish quits instead of standing still", async (t) => {
  const h = launch(t, { platform: "darwin", versions: { "orbit-releases": "1.0.193" } });
  await h.api.updaterBridge.check();
  await flush();
  await h.api.updaterBridge.install();
  assert.deepEqual(h.quits, ["quit"]);
  assert.equal(h.api.applyPendingUpdateInstall(), true);
  assert.deepEqual(h.updater._installs, ["install"]);

  h.updater.nativeUpdater.emit("error", new Error("No update available, can't quit and install"));
  assert.deepEqual(h.quits, ["quit", "quit"]);
});

// The shipped Windows updater itself; only Electron and the start of the program are stand-ins.
function vendoredWindowsUpdater(t, start) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "installer-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const electron = {
    app: { getVersion: () => "1.0.192", getPath: () => folder, getAppPath: () => folder, getName: () => "Wink", isPackaged: true, quit() {}, on() {}, once() {} },
    autoUpdater: new EventEmitter(),
    // Electron answers with the reason instead of throwing.
    shell: { openPath: async () => "Failed to open path" },
  };
  const load = Module._load;
  Module._load = (name, ...rest) => (name === "electron" ? electron : load(name, ...rest));
  t.after(() => {
    Module._load = load;
  });
  const { NsisUpdater } = createRequire(import.meta.url)("./vendor/electron-updater.cjs");
  const updater = new NsisUpdater({ provider: "github", owner: "aiedwardyi", repo: "orbit-releases" });
  updater.spawnLog = start;
  const file = path.join(folder, "Wink-1.0.193-x64.exe");
  fs.writeFileSync(file, "installer");
  updater.downloadedUpdateHelper = { file, downloadedFileInfo: { isAdminRightsRequired: false } };
  return { updater, file };
}

for (const [name, code, gone, opensAgain] of [
  ["a Windows installer the system refuses to start opens the old Wink again", "EPERM", false, true],
  ["a Windows installer an antivirus took away opens the old Wink again", "ENOENT", true, true],
  ["a Windows installer that starts leaves the old Wink closed", null, false, false],
]) {
  test(name, async (t) => {
    const { updater, file } = vendoredWindowsUpdater(t, async (program) => {
      if (code) throw Object.assign(new Error(`spawn ${program} ${code}`), { code });
      return true;
    });
    const h = launch(t, { windowsUpdater: updater });
    if (gone) fs.rmSync(file);

    completeQuitAfterCleanup({
      pendingUpdateInstall: true,
      quitAndInstall: () => h.api.applyPendingUpdateInstall(),
      relaunch: () => h.relaunches.push("relaunch"),
      quit: () => h.quits.push("quit"),
    });
    await flush();

    assert.deepEqual(h.relaunches, opensAgain ? ["relaunch"] : []);
    assert.deepEqual(h.quits, opensAgain ? ["quit"] : []);
  });
}

for (const [how, damage] of [
  ["changed", (file) => fs.writeFileSync(file, "instALLer")],
  ["cut short", (file) => fs.truncateSync(file, 3)],
  ["emptied", (file) => fs.truncateSync(file, 0)],
]) {
  test(`Restart never runs an installer that was ${how} after its download`, async (t) => {
    const started = [];
    const { updater, file } = vendoredWindowsUpdater(t, async (program) => {
      started.push(fs.readFileSync(program, "utf8"));
      return true;
    });
    const info = { url: "Wink-1.0.193-x64.exe", sha512: createHash("sha512").update("installer").digest("base64") };
    const offer = { version: "1.0.193", files: [info], sha512: info.sha512 };
    let downloads = 0;
    let fetched = "installer";
    updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: offer });
    updater.downloadUpdate = async () => {
      const helper = await updater.getOrCreateDownloadHelper();
      // As the real one: a file it knows is handed out again without a look inside (vendor:11923-11930).
      if (!(await helper.validateDownloadedPath(file, offer, { info }, { info() {}, warn() {} }))) {
        downloads += 1;
        fs.writeFileSync(file, fetched);
        await helper.setDownloadedFile(file, null, offer, { info }, path.basename(file), false);
      }
      updater.emit("update-downloaded", { ...offer, downloadedFile: file });
      return [file];
    };
    updater.downloadedUpdateHelper = null;
    updater.configOnDisk = { value: Promise.resolve({ updaterCacheDirName: "wink-updater-test" }) };
    const h = launch(t, { windowsUpdater: updater });
    await h.api.updaterBridge.check();
    await h.api.updaterBridge.download();
    assert.equal(h.status(), "downloaded");
    const quit = () => completeQuitAfterCleanup({
      pendingUpdateInstall: h.api.consumePendingUpdateInstall(),
      quitAndInstall: () => h.api.applyPendingUpdateInstall(),
      relaunch: () => h.relaunches.push("relaunch"),
      quit() {},
    });

    damage(file);
    await h.api.updaterBridge.install();
    assert.equal(downloads, 2);
    assert.deepEqual(h.quits, ["quit"]);

    // Changed again while Wink is closing: the old Wink opens again.
    damage(file);
    quit();
    await flush();
    assert.deepEqual(started, []);
    assert.deepEqual(h.relaunches, ["relaunch"]);

    // What keeps changing it is met with an error, not with endless downloads.
    fetched = "other";
    h.quits.length = 0;
    h.api.keepDownloadedUpdate();
    await h.api.updaterBridge.install();
    assert.deepEqual(h.quits, []);
    assert.equal(h.status(), "error");
    assert.equal(downloads, 3);

    fetched = "installer";
    await h.api.updaterBridge.download();
    await h.api.updaterBridge.install();
    quit();
    await flush();
    assert.deepEqual(started, ["installer"]);
  });
}

test("a Mac running from a read-only place never looks for an update there and says so when asked", async (t) => {
  const h = launch(t, { platform: "darwin", readOnly: true, versions: { "orbit-releases": "1.0.193" } });
  assert.deepEqual(h.timerList(), []);
  assert.equal(h.status(), "idle");
  await h.api.updaterBridge.check(true);
  await h.api.updaterBridge.download();
  await h.api.updaterBridge.install();
  assert.deepEqual(h.log, []);
  assert.deepEqual(h.quits, []);
  assert.equal(h.status(), "error");
  assert.match(h.api.updaterBridge.state().message, /read-only volume/);
});

test("a Windows PC never looks at the folder it runs from", async (t) => {
  const h = launch(t, { readOnly: true, versions: { "orbit-releases": "1.0.193" } });
  assert.deepEqual(h.timerList(), ["timeout 15000", "interval 600000"]);
});

test("the vendored Mac updater still has the parts the Mac path reads", () => {
  const vendor = fs.readFileSync(new URL("./vendor/electron-updater.cjs", import.meta.url), "utf8");
  assert.ok(vendor.includes('this.nativeUpdater = require("electron").autoUpdater;'));
  assert.ok(vendor.includes("this.squirrelDownloadedUpdate = false;"));
});

test("joining dev adds the jump list task, checks every 10 minutes and downloads the newest dev build", async (t) => {
  const h = launch(t, { versions: { "orbit-releases": "1.0.192", Wink: "1.0.193-dev.46" } });
  await h.api.switchUpdateChannel("dev");
  assert.equal(updateChannel.readUpdateChannel(h.userData), "dev");
  assert.deepEqual(h.tasks, [[TASK]]);
  assert.equal(h.timerList().at(-1), "interval 600000");
  // The background download re-checks both feeds once more.
  await flush();
  assert.deepEqual(h.probes, ["orbit-releases", "Wink", "orbit-releases", "Wink"]);
  assert.equal(h.status(), "downloaded");
  assert.equal(h.api.updaterBridge.state().version, "1.0.193-dev.46");
  assert.deepEqual(h.updater.downloads, ["1.0.193-dev.46"]);
});

test("a dev build on the dev channel is offered a stable release newer than every dev build", async (t) => {
  const h = launch(t, { running: "1.0.193-dev.45", channelFile: "dev", versions: { "orbit-releases": "1.0.193", Wink: "1.0.193-dev.46" } });
  await h.api.updaterBridge.check();
  await flush();
  assert.equal(h.status(), "downloaded");
  assert.equal(h.api.updaterBridge.state().version, "1.0.193");
});

test("back to stable from a dev build stages the latest stable, asks, and installs on Restart now", async (t) => {
  const h = launch(t, { running: "1.0.193-dev.45", channelFile: "dev", versions: { "orbit-releases": "1.0.192", Wink: "1.0.193-dev.47" }, responses: [0] });
  assert.deepEqual(h.tasks, [[TASK]]);
  await h.api.updaterBridge.download();
  assert.deepEqual(h.updater.downloads, ["1.0.193-dev.47"]);

  await h.api.switchUpdateChannel("stable");
  assert.deepEqual(h.updater.downloads, ["1.0.193-dev.47", "1.0.192"]);
  assert.deepEqual(h.dialogs, [{ message: "Wink 1.0.192 is ready.", detail: "Workers keep running.", buttons: ["Restart now", "Later"] }]);
  assert.deepEqual(h.quits, ["quit"]);
  assert.equal(h.api.consumePendingUpdateInstall(), true);
  assert.equal(updateChannel.readUpdateChannel(h.userData), "stable");
  // The task stays while the dev build runs, so Later or a failed install can try again.
  assert.deepEqual(h.tasks.at(-1), [TASK]);
});

test("the keep-running line never says panes or workers close", () => {
  for (const [locale, text, closes] of [["en", "Workers keep running.", /pane|clos|stop/i], ["ko", "작업자는 계속 실행돼요.", /창|닫|중지/]]) {
    assert.equal(translate(locale, "update.workersKeep"), text);
    assert.doesNotMatch(text, closes);
  }
});

test("back to stable with a worker running outside the worker host keeps the old line", async (t) => {
  const versions = { "orbit-releases": "1.0.192", Wink: "1.0.193-dev.47" };
  const h = launch(t, { running: "1.0.193-dev.45", channelFile: "dev", versions, stopped: 1 });
  await h.api.switchUpdateChannel("stable");
  assert.deepEqual(h.dialogs.map(({ detail }) => detail), ["Restarting closes every pane."]);
});

test("back to stable while the stable feed is unreachable never offers the dev build seen before", async (t) => {
  const versions = { "orbit-releases": "1.0.192", Wink: "1.0.193-dev.47" };
  const h = launch(t, { running: "1.0.193-dev.45", channelFile: "dev", versions, responses: [0] });
  await h.api.updaterBridge.check();
  await flush();
  assert.equal(h.status(), "downloaded");

  versions["orbit-releases"] = new Error("offline");
  await h.api.switchUpdateChannel("stable");
  assert.deepEqual(h.updater.downloads, ["1.0.193-dev.47"]);
  assert.notEqual(h.status(), "downloaded");
  assert.deepEqual(h.dialogs, []);
  assert.deepEqual(h.quits, []);
});

test("back to stable during a dev download lets it land, then stages stable instead", async (t) => {
  const h = launch(t, { running: "1.0.193-dev.45", channelFile: "dev", versions: { "orbit-releases": "1.0.192", Wink: "1.0.193-dev.47" }, responses: [0] });
  const transfer = deferred();
  h.updater.hold = transfer.promise;
  const download = h.api.updaterBridge.download();
  await flush();
  assert.equal(h.status(), "downloading");

  const back = h.api.switchUpdateChannel("stable");
  await flush();
  h.updater.hold = null;
  transfer.resolve();
  await Promise.all([download, back]);
  assert.deepEqual(h.updater.downloads, ["1.0.193-dev.47", "1.0.192"]);
  assert.equal(h.dialogs[0]?.message, "Wink 1.0.192 is ready.");
  assert.deepEqual(h.quits, ["quit"]);
});

test("the jump list task goes once a stable build runs on the stable channel", async (t) => {
  const onStable = launch(t, { running: "1.0.193", channelFile: "dev", versions: { "orbit-releases": "1.0.193", Wink: "1.0.194-dev.1" } });
  assert.deepEqual(onStable.tasks, [[TASK]]);
  await onStable.api.switchUpdateChannel("stable");
  assert.deepEqual(onStable.tasks.at(-1), []);
  assert.deepEqual(onStable.dialogs, []);

  // The first launch after a rollback clears the task the dev build left behind.
  const afterRollback = launch(t, { channelFile: "stable", versions: { "orbit-releases": "1.0.192" } });
  assert.deepEqual(afterRollback.tasks, [[]]);
});

test("a channel flag that lands before the updater starts is applied once it does", async (t) => {
  const h = launch(t, { running: "1.0.193-dev.45", channelFile: "dev", versions: { "orbit-releases": "1.0.192", Wink: "1.0.193-dev.47" }, responses: [0], early: ["dev", "stable"] });
  for (let i = 0; i < 10; i += 1) await flush();
  assert.equal(updateChannel.readUpdateChannel(h.userData), "stable");
  assert.deepEqual(h.updater.downloads, ["1.0.192"]);
  assert.equal(h.dialogs[0]?.message, "Wink 1.0.192 is ready.");
  assert.deepEqual(h.quits, ["quit"]);
});

test("joining dev during a stable check checks the dev feed once that check settles", async (t) => {
  const h = launch(t, { versions: { "orbit-releases": "1.0.192", Wink: "1.0.193-dev.46" } });
  const stableCheck = deferred();
  h.updater.checkHold = stableCheck.promise;
  h.timers[0].callback();
  await flush();
  assert.equal(h.status(), "checking");

  const join = h.api.switchUpdateChannel("dev");
  await flush();
  h.updater.checkHold = null;
  stableCheck.resolve();
  await join;
  await flush();
  assert.deepEqual(h.probes, ["orbit-releases", "Wink", "orbit-releases", "Wink"]);
  assert.equal(h.status(), "downloaded");
  assert.equal(h.api.updaterBridge.state().version, "1.0.193-dev.46");
});

test("a Windows staged installer removed by antivirus is never offered as ready and re-fetches instead of quitting dead", async (t) => {
  const h = launch(t, { versions: { "orbit-releases": "1.0.193" } });
  h.api.registerUpdaterIpc();
  const staged = path.join(h.userData, "Wink-1.0.193-setup.exe");
  let writeStaged = true;
  h.updater.downloadUpdate = () => {
    h.updater.downloads.push("1.0.193");
    if (writeStaged) fs.writeFileSync(staged, "setup");
    h.updater.installerPath = staged;
    h.updater.emit("update-downloaded", { version: "1.0.193", downloadedFile: staged });
    return Promise.resolve([staged]);
  };

  await h.api.updaterBridge.check();
  await flush();
  assert.equal(h.status(), "downloaded");
  assert.deepEqual(h.updater.downloads, ["1.0.193"]);

  // Antivirus removes the file on disk: neither bridge state nor IPC offers "downloaded", and Wink re-fetches it.
  fs.rmSync(staged);
  assert.notEqual(h.api.updaterBridge.state().status, "downloaded");
  await flush();
  assert.equal(h.status(), "downloaded");
  assert.deepEqual(h.updater.downloads, ["1.0.193", "1.0.193"]);
  assert.equal(fs.existsSync(staged), true);

  // If the file vanishes again and cannot be re-downloaded, pressing Restart never quits Wink.
  fs.rmSync(staged);
  writeStaged = false;
  assert.notEqual(h.ipc.get("update:get-state")().status, "downloaded");
  await flush();
  assert.notEqual(h.status(), "downloaded");
  await h.api.updaterBridge.install();
  assert.deepEqual(h.quits, []);
  assert.equal(h.status(), "error");
});
