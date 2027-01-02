import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { callQuitAndInstall, isCheckedInstaller } from "../app-quit.mjs";
import { translate } from "../i18n.mjs";
import * as updateChannel from "../update-channel.mjs";
import { createUpdaterCoordinator, isNewerVersion } from "../updater-coordinator.mjs";
import { ERROR_SITES } from "../../shared/error-report.mjs";

export const EXE = "C:\\Wink\\Orbit.exe";
const START = fs.readFileSync(new URL("../main.mjs", import.meta.url), "utf8").match(/ (startUpdater\(win[\s\S]*?\)\);)/)[1];

export function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function feedVersion(versions, repo, allowPrerelease) {
  const version = versions[repo];
  if (version instanceof Error) throw version;
  // Prereleases on the stable feed look for dev tags it never has (vendor:12564-12614).
  if (repo === "orbit-releases" && allowPrerelease) throw new Error("No published versions on GitHub");
  // Without prereleases the dev feed asks for a latest release it never has (vendor:12657-12669).
  if (repo === "Wink" && !allowPrerelease) throw new Error("Unable to find latest version on GitHub");
  return version;
}

// A check caches what it offers, and a download fetches that cache (vendor:14370-14409).
class FakeElectronUpdater extends EventEmitter {
  _repo = "orbit-releases";
  _offer = null;
  _channel = null;
  hold = null;
  checkHold = null;
  downloads = [];
  allowDowngrade = false;

  constructor(running, versions, log) {
    super();
    this._running = running;
    this._versions = versions;
    this._log = log;
    this.allowPrerelease = updateChannel.isDevBuild(running);
  }

  get channel() {
    return this._channel;
  }

  set channel(value) {
    this._channel = value;
    this.allowDowngrade = true;
  }

  on(event, listener) {
    this._log.push(`on ${event}`);
    return super.on(event, listener);
  }

  setFeedURL(options) {
    this._log.push("setFeedURL");
    this._repo = options.repo;
  }

  async checkForUpdates() {
    this._log.push("checkForUpdates");
    this.emit("checking-for-update");
    await this.checkHold;
    let version;
    try {
      version = feedVersion(this._versions, this._repo, this.allowPrerelease);
    } catch (error) {
      this.emit("error", error);
      throw error;
    }
    const isUpdateAvailable = isNewerVersion(version, this._running) || (this.allowDowngrade && isNewerVersion(this._running, version));
    if (isUpdateAvailable) this._offer = version;
    this.emit(isUpdateAvailable ? "update-available" : "update-not-available", { version });
    return { isUpdateAvailable, updateInfo: { version } };
  }

  downloadUpdate() {
    this._log.push("downloadUpdate");
    const version = this._offer;
    if (!version) return Promise.reject(new Error("Please check update first"));
    const land = () => {
      this.downloads.push(version);
      this.emit("update-downloaded", { version });
      if (this.nativeUpdater) queueMicrotask(() => this._prepare());
      return [`${version}.exe`];
    };
    return this.hold ? this.hold.then(land) : Promise.resolve().then(land);
  }
}

// A download ends once macOS has the ZIP, and macOS answers later (vendor:15323-15335, 15484-15523).
function likeMac(updater) {
  updater.nativeUpdater = new EventEmitter();
  updater.squirrelDownloadedUpdate = false;
  updater._installs = [];
  updater.nativeUpdater.on("error", (error) => updater.emit("error", error));
  updater.nativeUpdater.on("update-downloaded", () => (updater.squirrelDownloadedUpdate = true));
  updater._prepare = () => updater.nativeUpdater.emit("update-downloaded");
  updater.quitAndInstall = () => updater._installs.push("install");
}

export function launch(t, {
  platform = "win32", readOnly = false, running = "1.0.192", channelFile,
  versions = {}, responses = [], early = [], stopped = 0, onQuit, clock = {}, windowsUpdater,
} = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "updater-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  if (channelFile) updateChannel.writeUpdateChannel(userData, channelFile);
  const log = [];
  const target = windowsUpdater ?? new FakeElectronUpdater(running, versions, log);
  if (platform === "darwin") likeMac(target);
  const autoUpdater = new Proxy(target, {
    set(object, key, value) {
      if (!String(key).startsWith("_")) log.push(`set ${String(key)}`);
      object[key] = value;
      return true;
    },
  });
  const probes = [];
  class NsisUpdater {
    constructor(feed) {
      this.repo = feed.repo;
      this.autoDownload = true;
      this.allowPrerelease = updateChannel.isDevBuild(running);
      probes.push(feed.repo);
    }

    checkForUpdates() {
      if (this.autoDownload !== false) throw new Error("a probe would download");
      return Promise.resolve().then(() => ({ updateInfo: { version: feedVersion(versions, this.repo, this.allowPrerelease) } }));
    }
  }
  const h = {
    userData, log, updater: target, probes, timers: [], tasks: [], dialogs: [],
    quits: [], relaunches: [], states: [], ipc: new Map(),
  };
  const context = vm.createContext({
    app: {
      isPackaged: true,
      getVersion: () => running,
      getPath: (name) => (name === "logs" ? path.join(userData, "logs") : userData),
      quit: () => { h.quits.push("quit"); onQuit?.(); },
      relaunch: () => h.relaunches.push("relaunch"),
      setUserTasks: (tasks) => h.tasks.push(JSON.parse(JSON.stringify(tasks))),
    },
    dialog: {
      showMessageBox: async (_parent, { message, detail, buttons }) => {
        h.dialogs.push({ message, detail, buttons: [...buttons] });
        return { response: responses.shift() ?? 1 };
      },
    },
    ipcMain: { handle: (name, handler) => h.ipc.set(name, handler) },
    appendFileSync: fs.appendFileSync,
    existsSync: fs.existsSync,
    accessSync: (file) => {
      if (readOnly) throw Object.assign(new Error(`EROFS: read-only file system, access '${file}'`), { code: "EROFS" });
    },
    constants: fs.constants,
    dirname: path.dirname,
    mkdirSync: fs.mkdirSync,
    join: path.join,
    createUpdaterCoordinator,
    ERROR_SITES,
    callQuitAndInstall,
    isCheckedInstaller,
    readFile: fs.promises.readFile,
    ...updateChannel,
    require: (id) => {
      assert.equal(id, "./vendor/electron-updater.cjs");
      return { autoUpdater, NsisUpdater };
    },
    process: { platform, execPath: EXE },
    setTimeout: (callback, ms) => {
      h.timers.push({ kind: "timeout", ms, callback });
      return { unref() {} };
    },
    setInterval: (callback, ms) => {
      h.timers.push({ kind: "interval", ms, callback });
      return { unref() {} };
    },
    clearTimeout() {},
    clearInterval() {},
    ...clock,
  });
  const source = fs.readFileSync(new URL("../updater.mjs", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "")
    .replace("const require = createRequire(import.meta.url);", "")
    .replace(/^export /gm, "");
  const api = vm.runInContext(`${source}\n({ startUpdater, registerUpdaterIpc, switchUpdateChannel, updaterBridge, isUpdateInstallPending, keepDownloadedUpdate, updateUnderway, consumePendingUpdateInstall, applyPendingUpdateInstall, onUpdaterFailure })`, context);
  const win = {
    isDestroyed: () => false,
    webContents: {
      send(name, state) {
        if (name === "update:state") h.states.push(state.status);
      },
    },
  };
  for (const next of early) api.switchUpdateChannel(next);
  // As main.mjs starts it, beside a server that is too busy to answer.
  vm.runInNewContext(START, {
    startUpdater: api.startUpdater,
    win,
    nativeText: (key, vars) => translate("en", key, vars),
    terminalHost: { liveWorkerCount: () => stopped },
    fetch: () => new Promise(() => {}),
    SERVER_PORT: 1,
    serverToken: "",
  });
  return {
    ...h,
    api,
    timerList: () => h.timers.map(({ kind, ms }) => `${kind} ${ms}`),
    status: () => api.updaterBridge.state().status,
  };
}
