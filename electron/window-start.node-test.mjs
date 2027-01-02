import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { hideWindowsForQuit } from "./app-quit.mjs";
import * as boot from "./boot-page.mjs";
import { translate } from "./i18n.mjs";
import * as single from "./single-instance.mjs";

const require = createRequire(import.meta.url);
const windowState = require("./window-state.cjs");
const { openOrFocus, startDeviceWindow, watchDeviceLoad } = require("./device-window.cjs");
const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const section = (from, to) => {
  const start = main.indexOf(from);
  const end = main.indexOf(to, start + from.length);
  assert.ok(start !== -1 && end > start, from);
  return main.slice(start, end);
};

const saved = { x: -1390, y: 20, width: 901, height: 651 };
const workArea = { x: -1440, y: 0, width: 1440, height: 900 };
const connecting = boot.buildConnectingPage({ message: "Connecting" });
const appUrl = "http://127.0.0.1:49153";
const pcUrl = "https://studio.tail1234.ts.net/";
const settled = () => new Promise(setImmediate);

function fakeWindow() {
  const steps = [];
  const pictures = [];
  const contents = Object.assign(new EventEmitter(), {
    url: "",
    getURL: () => contents.url,
    isDestroyed: () => win.dead,
    isCrashed: () => false,
    isLoadingMainFrame: () => false,
    capturePage: () => new Promise((resolve) => pictures.push(resolve)),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    steps,
    dead: false,
    visible: false,
    minimized: false,
    maximized: false,
    bounds: { ...saved, width: saved.width + 3 }, // rounded up, as on a scaled display
    isDestroyed: () => win.dead,
    isVisible: () => win.visible && !win.minimized,
    isMinimized: () => win.minimized,
    isMaximized: () => win.maximized,
    isFocused: () => false,
    getBounds: () => win.bounds,
    getNormalBounds: () => win.bounds,
    setBounds: (bounds) => { win.bounds = bounds; },
    show: () => { steps.push("show"); win.visible = true; win.minimized = false; win.emit("show"); },
    maximize: () => { steps.push("maximize"); win.maximized = true; if (!win.visible) { win.visible = true; win.emit("show"); } },
    minimize: () => { win.minimized = true; },
    restore: () => { steps.push("restore"); win.minimized = false; },
    hide: () => { win.visible = false; },
    focus: () => steps.push("focus"),
    loadURL: async (url) => {
      steps.push(url);
      contents.emit("did-start-navigation", {}, url, false, true);
      contents.url = url;
      contents.emit("did-navigate", {}, url, 200);
    },
    layOut: async () => { win.emit("ready-to-show"); await settled(); },
    draw: async () => { await win.layOut(); pictures.splice(0).forEach((done) => done()); await settled(); },
  });
  return win;
}

function mainStart({ maximized = false, platform = "win32" } = {}) {
  const lines = [];
  const saves = [];
  const context = vm.createContext({
    ...single, ...boot, ...windowState,
    restored: { bounds: saved, maximized },
    screen: { getDisplayMatching: () => ({ workArea }) },
    app: { isPackaged: true },
    process: { platform, uptime: () => 1.5 },
    slog: (line) => lines.push(line),
    writeWindowState: (win) => saves.push({ bounds: win.getNormalBounds(), maximized: win.isMaximized() }),
    applyUnreadBadge() {}, setTimeout: () => ({ unref() {} }), clearTimeout() {},
    packagedBootPhase: boot.BOOT_CONNECTING, serverReady: false, SERVER_PORT: 49153,
    serverStartConflictOnly: false, serverKeptStopping: false, buildErrorPage: () => "data:offline", connectingPageHref: () => connecting,
    deliverPackageInstall() {}, deliverNotificationTarget() {}, resetFailed: false, startupWindowMs: 0, startupWindowCreated: true, firstPageDrawn: null,
  });
  vm.runInContext(`${section("function installWindowStatePersistence(", "function applyUnreadBadge(")}
    ${section("function activateMainWindow() {", "function queuePackageInstall(")}
    ${section("function packagedWindowHref(", "async function runPackagedSmoke(")}
    function open() {${section("win.setBackgroundColor(chrome.color);\n  }\n", 'win.once("closed", () => {').split("\n").slice(2).join("\n")}}`, context);
  context.createWindow = () => {
    const win = fakeWindow();
    context.win = context.mainWindow = win;
    context.open();
    void win.loadURL(vm.runInContext("packagedWindowHref()", context));
    return win;
  };
  return {
    context, lines, saves, win: context.createWindow(),
    log: () => vm.runInContext(`{${section("startupWindowCreated = true;", "if (!verifyProbe) startUpdater(")}}`, context),
    server: async (ready) => {
      context.startServerPackaged = async () => ready;
      void vm.runInContext(`(async () => {${section("serverReady = await startServerPackaged();", "await secureComposioConfig();")}})()`, context);
      await settled();
    },
  };
}
const shows = (win) => win.steps.filter((step) => step === "show" || step === "maximize");

for (const [name, before] of [["no page is laid out", () => {}], ["the first frame is still being drawn", (win) => win.layOut()], ["the window is minimized", (win) => win.minimize()]]) {
  test(`the app opens as soon as the server has settled while ${name}`, async () => {
    for (const ready of [true, false]) {
      const { win, server } = mainStart();
      await before(win);
      await server(ready);
      assert.equal(win.webContents.url, ready ? appUrl : "data:offline");
    }
  });
}

test("batches unsent drafts to disk every second from the first window", () => {
  const flush = main.indexOf('app.commandLine.appendSwitch("enable-aggressive-domstorage-flushing")');
  assert.ok(flush >= 0 && flush < main.indexOf("app.whenReady()"));
});

test("a page that is replaced before it is drawn is never shown, and the app's first frame shows the window", async () => {
  const { win, server } = mainStart();
  await win.layOut();
  await server(true);
  win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", connecting, true);
  assert.equal(win.visible, false);
  await win.draw();
  assert.deepEqual(shows(win), ["show"]);
});

test("a frame of the replaced page that comes late does not show the window", async () => {
  const { win, server } = mainStart();
  let done;
  win.webContents.capturePage = () => new Promise((resolve) => { done = resolve; });
  await win.layOut();
  await server(true);
  done();
  await settled();
  assert.equal(win.visible, false);
});

test("the connecting page's load does not show it undrawn, and the app's does", async () => {
  const { win, server } = mainStart();
  win.webContents.emit("did-finish-load");
  assert.equal(win.visible, false);
  await server(true);
  win.webContents.emit("did-finish-load");
  assert.equal(win.visible, true);
});

test("a loaded app or PC page shows its window though its first frame is still being drawn", async () => {
  const { win: app, server } = mainStart();
  await server(true);
  const pc = fakeWindow();
  void startDeviceWindow(pc, connecting, pcUrl, "win32");
  await settled();
  for (const win of [app, pc]) {
    await win.layOut();
    assert.equal(win.visible, false);
    win.webContents.emit("did-finish-load");
    assert.deepEqual(shows(win), ["show"]);
    await win.draw();
    assert.deepEqual(shows(win), ["show"]);
  }
});

for (const [event, ...args] of [["render-process-gone", {}, { reason: "crashed" }], ["did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", appUrl, true]]) {
  test(`${event} shows a window that has nothing to draw`, () => {
    const { win } = mainStart();
    win.webContents.emit(event, ...args);
    assert.deepEqual(shows(win), ["show"]);
  });
}

test("a maximized window is drawn at that size while hidden and keeps the saved size to go back to", async () => {
  const { win, saves } = mainStart({ maximized: true });
  assert.deepEqual(win.bounds, workArea);
  await win.draw();
  assert.deepEqual(shows(win), ["maximize"]);
  win.emit("close", {});
  assert.deepEqual(saves, [{ bounds: saved, maximized: true }]);
});

test("a size from before the window was shown is never saved", () => {
  const { win, saves } = mainStart({ maximized: true });
  win.emit("close", {});
  assert.deepEqual(saves, []);
});

test("a second start before the first frame opens the window as saved, and later changes stay", async () => {
  const { win, context } = mainStart({ maximized: true });
  context.activateMainWindow();
  assert.deepEqual([win.visible, win.maximized, win.bounds], [true, true, saved]);
  const chosen = { x: 100, y: 100, width: 710, height: 510 };
  Object.assign(win, { maximized: false, bounds: chosen });
  win.minimize();
  await win.draw();
  assert.deepEqual([win.minimized, win.maximized, win.bounds], [true, false, chosen]);
  assert.equal(shows(win).filter((step) => step === "maximize").length, 1);
});

test("a window that was minimized before its first frame stays minimized", async () => {
  const { win, saves } = mainStart();
  win.minimize();
  await win.draw();
  assert.deepEqual([win.minimized, shows(win)], [true, []]);
  win.emit("close", {});
  assert.equal(saves.length, 1);
});

test("asking for a closed main window shows the new one at once", () => {
  const { context } = mainStart();
  context.mainWindow = null;
  context.activateMainWindow();
  assert.equal(context.mainWindow.visible, true);
});

test("nothing brings a window back once the app quits", async () => {
  const { win, context } = mainStart();
  hideWindowsForQuit([win], win, null);
  await win.draw();
  context.activateMainWindow();
  assert.deepEqual([win.visible, win.steps.includes("focus")], [false, false]);

  const updating = mainStart().win;
  hideWindowsForQuit([updating], updating, "data:updating");
  await updating.draw();
  assert.equal(updating.visible, true);
});

test("the log and the start time name the moment the window shows, once", async () => {
  const { win, lines, log, context } = mainStart();
  const childEnv = () => vm.runInContext(`({${main.match(/^.*OMB_STARTUP_WINDOW_MS.*$/m)[0]}})`, vm.createContext({ startupWindowMs: context.startupWindowMs }));
  log();
  assert.deepEqual(lines, []);
  assert.deepEqual(Object.keys(childEnv()), []);
  await win.draw();
  win.hide();
  win.show();
  assert.equal(lines.filter((line) => line.startsWith("window shown packaged=true")).length, 1);
  assert.equal(childEnv().OMB_STARTUP_WINDOW_MS, "1500");
});

for (const platform of ["darwin", "linux"]) {
  test(`${platform} shows the window at once and maximizes after`, () => {
    const { win, lines, log } = mainStart({ maximized: true, platform });
    assert.deepEqual(win.steps, ["show", "maximize", connecting]);
    log();
    assert.equal(lines.length, 1);
  });
}

test("another PC is asked before its window's first frame, and choosing it again shows the window", async () => {
  const win = fakeWindow();
  const windows = new Map();
  const watch = watchDeviceLoad(win.webContents, { host: "studio.tail1234.ts.net", url: pcUrl, failurePage: "data:failure", log() {}, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} });
  const choose = () => openOrFocus(windows, pcUrl, () => win, () => watch.reloadIfStuck());
  void startDeviceWindow(choose(), connecting, pcUrl, "win32");
  await settled();
  assert.deepEqual([win.webContents.url, win.visible], [pcUrl, false]);
  choose();
  assert.equal(win.visible, true);
  await win.draw();
  assert.deepEqual(shows(win), ["show"]);
});

function mainFirstPageRun({ packaged = true, serverReady = true } = {}) {
  const win = fakeWindow();
  let pageResolved = false;
  let adoptCalls = 0;
  let delivered = 0;
  const errorUrl = `data:text/html;charset=utf-8,${encodeURIComponent(boot.markFailedBootPage("<html><body>Boot failed</body></html>"))}`;
  const context = vm.createContext({
    ...boot,
    app: { isPackaged: packaged, getPath: () => "C:\\fake" },
    process: { env: {} },
    verifyProbe: null,
    serverReady,
    packagedBootPhase: serverReady ? boot.BOOT_READY : boot.BOOT_FAILED,
    SERVER_PORT: 49153,
    quitting: false,
    terminalBridgeAccess: null,
    paneRuns: { restarted: () => new Map(), detached: () => [], fence() {} },
    paneMailbox: async () => null,
    paneBotNames: async () => ({}),
    terminalHost: { shareOpen: async () => {} },
    workerHost: { onDisconnect() {} },
    adoptWorkers: async () => { adoptCalls++; },
    publishTerminalDiscovery: async () => {},
    deliverMailboxOutbox: async () => undefined,
    recoverWorkers: async () => {},
    postPaneNote: async () => {},
    slog() {},
    setInterval: () => ({ unref() {} }),
    win,
    deliverPackageInstall: () => { delivered++; },
    deliverNotificationTarget() {},
    markPageResolved: () => { pageResolved = true; },
  });
  const firstPageDecl = section("let firstPageLoaded;", "// The runtime lives outside");
  const loadHandlers = section('  win.webContents.on("did-finish-load", () => {', '  win.webContents.on("before-input-event"');
  const afterDevWatch = main.indexOf("watchDevServer({");
  const workerStart = main.indexOf("  if (!verifyProbe", afterDevWatch);
  const workerEnd = main.indexOf("  // The companion the user left on", workerStart);
  assert.ok(afterDevWatch > 0 && workerStart > afterDevWatch && workerEnd > workerStart);
  const workerBlock = main.slice(workerStart, workerEnd);
  vm.runInContext(`
    ${firstPageDecl}
    firstPage.then(() => markPageResolved());
    ${loadHandlers}
    async function runWorkerBoot() {
      ${workerBlock}
    }
    void runWorkerBoot();
  `, context);
  return {
    win,
    errorUrl,
    context,
    isFirstPageDone: () => pageResolved,
    adoptCalls: () => adoptCalls,
    delivered: () => delivered,
    revive: async () => {
      context.serverReady = true;
      context.packagedBootPhase = boot.BOOT_READY;
      vm.runInContext("void runWorkerBoot()", context);
      await win.loadURL(appUrl);
      win.webContents.emit("did-finish-load");
      await settled();
    },
  };
}

test("did-fail-load and render-process-gone unblock firstPage waiters, and reload works afterwards", async () => {
  const failed = mainFirstPageRun({ packaged: true, serverReady: true });
  await failed.win.loadURL(appUrl);
  // Aborted navigation (-3) and subframe failures must not unblock firstPage early.
  failed.win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", connecting, true);
  failed.win.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", `${appUrl}/frame`, false);
  await settled();
  assert.equal(failed.isFirstPageDone(), false);

  failed.win.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", appUrl, true);
  await settled();
  assert.equal(failed.isFirstPageDone(), true);

  // Reloading afterwards still runs normal did-finish-load delivery.
  await failed.win.loadURL(appUrl);
  failed.win.webContents.emit("did-finish-load");
  await settled();
  assert.equal(failed.delivered(), 1);

  const crashed = mainFirstPageRun({ packaged: true, serverReady: true });
  await crashed.win.loadURL(appUrl);
  crashed.win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await settled();
  assert.equal(crashed.isFirstPageDone(), true);
});

test("BOOT_FAILED error page neither unblocks firstPage nor starts the worker host, and revival starts normally", async () => {
  const failedBoot = mainFirstPageRun({ packaged: true, serverReady: false });
  await failedBoot.win.loadURL(failedBoot.errorUrl);
  failedBoot.win.webContents.emit("did-finish-load");
  await settled();
  assert.equal(failedBoot.isFirstPageDone(), false);
  assert.equal(failedBoot.adoptCalls(), 0);

  await failedBoot.revive();
  assert.equal(failedBoot.isFirstPageDone(), true);
  assert.equal(failedBoot.adoptCalls(), 1);
});

for (const locale of ["en", "ko"]) for (const fault of ["refused", "dies", "stalls"]) {
  test(`a first page that ${fault} shows the failed start with Retry, and Retry opens Wink (${locale})`, async () => {
    const win = fakeWindow();
    const contents = win.webContents;
    const timers = new Map();
    const pass = async (ms) => {
      for (const [id, timer] of [...timers]) if (timer.ms <= ms && timers.delete(id)) timer.run();
      await settled();
    };
    let healthy = false;
    const { loadURL } = win;
    win.loadURL = contents.loadURL = async (url) => {
      await loadURL(url);
      if (url.startsWith("data:") || healthy) {
        contents.emit("dom-ready");
        contents.emit("did-finish-load");
      } else if (fault === "refused") contents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", url, true);
      else if (fault === "dies") contents.emit("render-process-gone", {}, { reason: "crashed" });
    };
    const context = vm.createContext({
      ...boot, win, mainWindow: win, app: { isPackaged: true }, process: { platform: "win32" }, path, LOG_DIR: "C:\\logs", FONTS_DIR: "",
      serverReady: true, packagedBootPhase: boot.BOOT_READY, SERVER_PORT: 49153, serverStartConflictOnly: false, serverKeptStopping: false,
      SERVER_BOOT_TIMEOUT_MS: 60_000, WINDOWS_CAPTION_HEIGHT: 32, chrome: {}, persistedSkin: "", serveNativeFonts() {}, slog() {},
      nativeText: (key) => translate(locale, key), uiLocale: () => locale, nativeLook: () => ({ color: "#fff", symbolColor: "#111", style: "" }),
      setTimeout: (run, ms) => { const id = {}; timers.set(id, { run, ms }); return id; }, clearTimeout: (id) => timers.delete(id),
    });
    contents.session = {};
    vm.runInContext(`${section("function escapeHtml(", "function uiLocale()")}
      ${section("function buildErrorPage(", "// How long one packaged-server child")}
      ${section("function packagedWindowHref(", "function livePackagedWindow(")}
      ${section("  if (app.isPackaged) {\n    serveNativeFonts(", "  return win;")}`, context);
    for (let attempt = 0; attempt < 2; attempt++) {
      await pass(60_000);
      assert.ok(boot.isFailedBootPageUrl(contents.url));
      const page = decodeURIComponent(contents.url);
      assert.ok(page.includes(translate(locale, "packaged.bootTitle").replace("'", "&#39;")));
      const [, script, label] = page.match(/<button [^>]*onclick="([^"]*)"[^>]*>([^<]*)<\/button>/);
      assert.equal(label, translate(locale, "packaged.deviceRetry"));
      healthy = attempt === 1;
      vm.runInNewContext(script, { location: { assign: (url) => void win.loadURL(url) } });
      await settled();
    }
    assert.equal(contents.url, appUrl);
    await pass(Infinity);
    // Once Wink was there, what happens to a later page is not a failed start.
    contents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", appUrl, true);
    await pass(Infinity);
    assert.equal(contents.url, appUrl);
  });
}

test("a first page that is only slow is left alone", async () => {
  const win = fakeWindow();
  const timers = [];
  let failures = 0;
  boot.watchFirstPage(win.webContents, { limitMs: 60_000, showFailure: () => failures++, setTimeout: (run) => timers.push(run), clearTimeout: (id) => delete timers[id - 1] });
  await win.loadURL(connecting);
  win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await win.loadURL(appUrl);
  win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", connecting, true);
  win.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", `${appUrl}/frame`, false);
  win.webContents.emit("dom-ready");
  timers.forEach((run) => run());
  assert.equal(failures, 0);
});
