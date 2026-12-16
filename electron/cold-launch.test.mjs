import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import * as boot from "./boot-page.mjs";
import { nativePageLook, skinChrome, skinThemeSource, isKnownSkin } from "./skin-overlay.cjs";
import { WINDOWS_CAPTION_HEIGHT, windowChromeOptions } from "./window-chrome.mjs";
import { normalizeUnreadCount, resolveWindowState } from "./window-state.cjs";

import { createCloseGuard } from "./close-guard.mjs";
import { createServerRevival } from "./server-revival.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const main = readFileSync(join(here, "main.mjs"), "utf8");

function sourceBetween(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from === -1 ? 0 : from + start.length);
  if (from < 0 || to < 0) {
    throw new Error(`missing source markers ${JSON.stringify(start)} .. ${JSON.stringify(end)}`);
  }
  return source.slice(from, to);
}

describe("Windows packaged first window", () => {
  // Run the real create -> connecting -> reveal path without starting Electron.
  function launch({ createFromPath, setOverlayIcon }, unreadCount = 0) {
    const events = [];
    const noop = () => {};
    const display = { workArea: { x: 0, y: 0, width: 1440, height: 900 } };
    const win = {
      isDestroyed: () => false, isVisible: () => false, on: noop, once: noop,
      setBackgroundColor: noop, show: () => events.push("shown"), setOverlayIcon,
      webContents: {
        on: noop, setWindowOpenHandler: noop, getURL: () => events.at(-1),
        session: { webRequest: { onBeforeSendHeaders: noop } },
      },
      loadURL: async (url) => { events.push(url); },
    };
    const badge = main.match(/^function applyUnreadBadge\([\s\S]*?^}/m)[0];
    const create = sourceBetween(main, "function createWindow()", "async function runPackagedSmoke");
    runInNewContext(`${badge}\n${create}\nconst win = createWindow(); serverReady = true; revealPackagedApp(win);`, {
      ...boot, packagedBootPhase: boot.BOOT_CONNECTING, SERVER_PORT: 8799, serverReady: false,
      app: { isPackaged: true }, process: { platform: "win32", env: {} }, mainWindow: null,
      BrowserWindow: function () { return win; }, screen: { getPrimaryDisplay: () => display, getAllDisplays: () => [display] },
      nativeImage: { createFromPath }, unreadCount, unreadOverlayIcon: null, normalizeUnreadCount,
      readWindowState: () => null, resolveWindowState, installWindowStatePersistence: noop,
      nativeTheme: {}, startSkin: () => "onyx", skinChrome, skinThemeSource, isKnownSkin,
      nativeLook: (skin) => nativePageLook(skin, "system-ui"), serveNativeFonts: noop, FONTS_DIR: "",
      WINDOWS_CAPTION_HEIGHT, windowChromeOptions, uiLocale: () => "en", nativeText: (key) => key,
      path: { join }, __dirname: here, BRAND: null, APP_ICON: "icon.png", verifyProbe: null,
      retargetUpdater: noop, holdBrandTitle: noop, brandTaskbar: noop, brandWindowOptions: noop,
      windowsAppUserModelId: noop, installPointAsk: noop, ipcMain: {}, globalShortcut: {}, slog: (message) => events.push(message),
    });
    return events;
  }

  it("reaches the connecting and app pages even if the taskbar rejects the badge", () => {
    const events = launch({
      createFromPath: () => ({ resize: () => ({}) }),
      setOverlayIcon() { throw new Error("taskbar unavailable"); },
    });
    expect(events[0]).toBe("shown");
    expect(boot.isConnectingPageUrl(events.at(-2))).toBe(true);
    expect(events.at(-1)).toBe("http://127.0.0.1:8799");
    expect(events).toContain("unread badge failed: taskbar unavailable");
  });

  it("clears the badge on launch without reading the icon file", () => {
    const badges = [];
    const events = launch({
      createFromPath() { throw new Error("unnecessary icon read"); },
      setOverlayIcon: (icon) => badges.push(icon),
    });
    expect(badges).toEqual([null]);
    expect(events.at(-1)).toBe("http://127.0.0.1:8799");
  });

  it("still restores an unread overlay when a window reopens", () => {
    const icon = { isEmpty: () => false };
    const badges = [];
    launch({
      createFromPath: () => ({ resize: () => icon }),
      setOverlayIcon: (...args) => badges.push(args),
    }, 2);
    expect(badges).toEqual([[icon, "2 unread conversations"]]);
  });
});

describe("packaged cold launch does not hide the window behind the harness", () => {
  it("does not start a built-in browser on launch or activation", () => {
    expect(main).not.toMatch(/\b(?:startBrowserSurface|createBrowserHost|createBrowserSurfaceManager)\b/);
  });

  it("wires phone keep-awake before waiting for server readiness", () => {
    const startOn = sourceBetween(main, "async function startServerOn(", "async function startServerPackaged(");
    expect(startOn).toContain("keepAwake.setPhoneServer(proc)");
    expect(startOn.indexOf("keepAwake.setPhoneServer(proc)")).toBeLessThan(startOn.indexOf("await pollServerIdentity("));
  });

  it("reads AC power and tracks battery changes after Electron is ready", () => {
    const ready = sourceBetween(main, "app.whenReady().then(async () => {", "app.on(\"window-all-closed\"");
    expect(ready).toContain("keepAwake.setOnBattery(powerMonitor.isOnBatteryPower())");
    expect(ready).toContain('powerMonitor.on("on-ac", () => keepAwake.setOnBattery(false))');
    expect(ready).toContain('powerMonitor.on("on-battery", () => keepAwake.setOnBattery(true))');
  });

  it("releases every keep-awake reason before quit cleanup", () => {
    const quit = main.slice(main.indexOf('app.on("before-quit"'));
    expect(quit).toContain("keepAwake.stop()");
    expect(quit.indexOf("keepAwake.stop()")).toBeLessThan(quit.indexOf("const cleanup = Promise.race("));
  });

  it("restarts the packaged server when it dies after startup, but not on quit", () => {
    const startOn = sourceBetween(main, "async function startServerOn(", "async function startServerPackaged(");
    const adopted = sourceBetween(startOn, "if (serverProc === proc) {", "slog(`exited code=");
    expect(adopted).toContain("reviveServer()");
    expect(main).toContain('connectingPageHref(undefined, "packaged.restarting")');
    // Nothing unsaved: the quit goes on with no prompt, and the server exiting under its cleanup is not restarted.
    const app = new EventEmitter();
    app.quit = () => {};
    const confirm = vi.fn();
    const start = vi.fn();
    const revived = [];
    const context = {
      app, process: { once() {} }, quitting: false, keepDownloadedUpdate() {}, googleAccount: { cancel() {} }, errorReports: { stop() {} }, keepAwake: { stop() {} }, nativeActions: {},
      closeGuard: createCloseGuard({ platform: "win32", workerCount: () => 0, botBusy: () => false, unsaved: () => false, confirm }),
      stopUtilityChild: async () => { revived.push(revive()); },
      BrowserWindow: { getAllWindows: () => [] }, mainWindow: null, hideWindowsForQuit() {}, isUpdateInstallPending: () => false, terminalHost: { dispose: async () => {} },
      serverProc: null, stopCua: async () => {}, terminalBridge: { close: async () => {} }, stopDesktopCompanion: async () => {},
      consumePendingUpdateInstall: () => false, completeQuitAfterCleanup() {}, setTimeout: () => ({ unref() {} }),
    };
    const revive = createServerRevival({ quitting: () => context.quitting, start, show() {} });
    runInNewContext(main.slice(main.indexOf("const CUA_STOP_TIMEOUT_MS =")), context);
    app.emit("before-quit", { preventDefault() {} });
    expect(confirm).not.toHaveBeenCalled();
    expect(revived).toEqual([null]);
    expect(start).not.toHaveBeenCalled();
  });

  it("creates and shows the window before awaiting startServerPackaged", () => {
    const ready = sourceBetween(main, "app.whenReady().then(async () => {", "app.on(\"window-all-closed\"");
    const windowAt = ready.indexOf("createWindow()");
    const serverAt = ready.indexOf("await startServerPackaged()");
    expect(windowAt).toBeGreaterThan(-1);
    expect(serverAt).toBeGreaterThan(-1);
    expect(windowAt).toBeLessThan(serverAt);
  });

  it("loads a local connecting page when the packaged child is not up yet", () => {
    const create = sourceBetween(main, "function createWindow() {", "function revealPackagedApp(");
    expect(create).toContain("packagedWindowHref(");
    expect(create).toContain("buildConnectingPage(");
    expect(create).toContain("win.show()");
    expect(main).toContain("function revealPackagedApp(");
    expect(main).toContain("buildConnectingPage(");
  });

  it("starts CUA after the first window exists so the daemon does not contend with first paint", () => {
    const ready = sourceBetween(main, "app.whenReady().then(async () => {", "app.on(\"window-all-closed\"");
    expect(ready.indexOf("createWindow()")).toBeLessThan(ready.indexOf("startCua()"));
  });

  it("overlaps credential I/O with first paint instead of awaiting keys first", () => {
    const ready = sourceBetween(main, "app.whenReady().then(async () => {", "app.on(\"window-all-closed\"");
    const start = ready.indexOf("loadSecureCredentials()");
    const windowAt = ready.indexOf("createWindow()");
    const awaitCreds = ready.search(/await credentialsReady/);
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(windowAt);
    expect(windowAt).toBeLessThan(awaitCreds);
  });

  it("reveals the live main window so a closed connecting page cannot stick", () => {
    const reveal = sourceBetween(main, "function revealPackagedApp(", "async function runPackagedSmoke");
    expect(reveal).toContain("livePackagedWindow(");
    expect(reveal).toContain("shouldReloadPackagedWindow(");
    expect(reveal).toMatch(/packagedBootPhase = serverReady \? BOOT_READY : BOOT_FAILED/);
    expect(reveal).toContain("createWindow()");
    expect(reveal).toMatch(/target\.isDestroyed\(\)/);
  });

  it("registers activate before the packaged harness wait", () => {
    const ready = sourceBetween(main, "app.whenReady().then(async () => {", "app.on(\"window-all-closed\"");
    const windowAt = ready.indexOf("createWindow()");
    const activateAt = ready.indexOf("app.on(\"activate\"");
    const serverAt = ready.indexOf("await startServerPackaged()");
    expect(windowAt).toBeGreaterThan(-1);
    expect(activateAt).toBeGreaterThan(windowAt);
    expect(activateAt).toBeLessThan(serverAt);
  });

  it("does not consume orbit://install on the connecting page", () => {
    const deliver = sourceBetween(main, "function deliverPackageInstall(", "function queuePackageInstall(");
    expect(deliver).toContain("shouldDeliverPackageInstall(");
  });

  it("runs packaged smoke against the harness URL, not the connecting page", () => {
    expect(main).toContain("shouldStartPackagedSmoke(");
    expect(main).toContain("isPackagedAppUrl(");
    expect(main).toContain("OMB_SMOKE_TEST");
  });

  it("still requires identity then app token before packaged harness ready", () => {
    const startOn = sourceBetween(main, "async function startServerOn(", "async function startServerPackaged(");
    expect(startOn).toContain("waitForAppToken(proc");
    expect(startOn).toContain("await pollServerIdentity(");
    const identityAt = startOn.indexOf("await pollServerIdentity(");
    const tokenAwaitAt = startOn.indexOf("await tokenReady");
    expect(identityAt).toBeGreaterThan(-1);
    expect(tokenAwaitAt).toBeGreaterThan(identityAt);
    // Token alone must not short-circuit: identity outcome must gate the token await.
    expect(startOn).toMatch(/if \(identity\.outcome === "ready"\) \{\s*const token =\s*await tokenReady/);
  });

  it("forks the thin packaged-boot entry so health can answer before the fat harness parses", () => {
    expect(main).toContain("packaged-boot.js");
    expect(main).toMatch(/server", "packaged-boot\.js"/);
  });

  it("reveals the live UI before packaged credential migrations", () => {
    const ready = sourceBetween(main, "app.whenReady().then(async () => {", "app.on(\"window-all-closed\"");
    const revealAt = ready.indexOf("revealPackagedApp(win)");
    const composioAt = ready.indexOf("secureComposioConfig()");
    const workspaceAt = ready.indexOf("secureWorkspaceConfig()");
    const serverAt = ready.indexOf("await startServerPackaged()");
    const credentialsAt = ready.indexOf("openSecureCredentialDocument(");
    expect(revealAt).toBeGreaterThan(-1);
    expect(composioAt).toBeGreaterThan(-1);
    expect(workspaceAt).toBeGreaterThan(-1);
    expect(serverAt).toBeGreaterThan(-1);
    expect(credentialsAt).toBeGreaterThan(-1);
    expect(credentialsAt).toBeLessThan(serverAt);
    expect(serverAt).toBeLessThan(revealAt);
    expect(revealAt).toBeLessThan(composioAt);
    expect(revealAt).toBeLessThan(workspaceAt);
    expect(ready.indexOf("await secureComposioConfig()")).toBeGreaterThan(revealAt);
    expect(ready.indexOf("await secureWorkspaceConfig()")).toBeGreaterThan(revealAt);
  });
});
