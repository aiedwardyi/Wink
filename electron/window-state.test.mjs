import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { normalizeUnreadCount, parseWindowState, resolveWindowState, showWhenDrawn } = require("./window-state.cjs");

const primary = { x: 0, y: 0, width: 1920, height: 1080 };
const left = { x: -1600, y: 0, width: 1600, height: 900 };

function undrawnWindow() {
  const steps = [];
  const capture = Promise.withResolvers();
  const win = Object.assign(new EventEmitter(), {
    destroyed: false,
    isDestroyed: () => win.destroyed,
    webContents: Object.assign(new EventEmitter(), {
      capturePage: (_rect, options) => {
        steps.push(options?.stayHidden ? "draw hidden" : "draw");
        return capture.promise;
      },
    }),
  });
  return { win, steps, capture, show: () => steps.push("show") };
}
const settled = () => new Promise(setImmediate);

describe("a window's first frame", () => {
  it.each([false, true])("loads the first packaged window when setting an empty overlay throws = %s", async fails => {
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const setOverlayIcon = vi.fn(() => { if (fails) throw Error("overlay refused"); });
    const loadURL = vi.fn();
    const win = { setOverlayIcon, loadURL, isDestroyed: () => false, once() {}, on() {}, webContents: { setWindowOpenHandler() {}, on() {}, session: { protocol: {} } } };
    const badge = main.slice(main.indexOf("function applyUnreadBadge("), main.indexOf("\n}", main.indexOf("function applyUnreadBadge(")) + 2);
    const start = main.indexOf('if (process.platform === "win32" && app.isPackaged)', main.indexOf("function createWindow("));
    const startup = main.slice(start, main.indexOf("return win;", start));
    const run = () => runInNewContext(badge + "\n" + startup, {
      normalizeUnreadCount, unreadCount: 0, unreadOverlayIcon: null, APP_ICON: "fake",
      process: { platform: "win32", env: {} }, nativeImage: { createFromPath: () => ({ resize: () => ({ isEmpty: () => false }) }) },
      app: { isPackaged: true }, win, restored: { maximized: false }, showWhenDrawn() {}, chrome: {}, persistedSkin: "light",
      serveNativeFonts() {}, watchFirstPage() {}, SERVER_BOOT_TIMEOUT_MS: 60_000, setTimeout, clearTimeout, FONTS_DIR: "fake", packagedWindowHref: () => "fixture",
    });
    const error = await Promise.resolve().then(run).then(() => null, error => error.message);
    expect(setOverlayIcon).toHaveBeenCalledWith(null, "No unread conversations");
    expect(loadURL, error).toHaveBeenCalledWith("fixture");
  });

  it("stays hidden until its first page is drawn", async () => {
    const { win, steps, capture, show } = undrawnWindow();
    showWhenDrawn(win, show);
    win.webContents.emit("dom-ready");
    await settled();
    expect(steps).toEqual([]);
    win.emit("ready-to-show");
    await settled();
    expect(steps).toEqual(["draw hidden"]);
    capture.resolve();
    await settled();
    expect(steps).toEqual(["draw hidden", "show"]);
  });

  it.each([
    ["the page fails to load", (win) => win.webContents.emit("did-fail-load")],
    ["the page crashes", (win) => win.webContents.emit("render-process-gone")],
    ["its frame cannot be drawn", (win, capture) => { win.emit("ready-to-show"); capture.reject(new Error("nothing to draw")); }],
  ])("still shows when %s", async (_name, fail) => {
    const { win, steps, capture, show } = undrawnWindow();
    showWhenDrawn(win, show);
    fail(win, capture);
    await settled();
    expect(steps.at(-1)).toBe("show");
  });

  it("is never shown after it closed", async () => {
    const { win, steps, capture, show } = undrawnWindow();
    showWhenDrawn(win, show);
    win.emit("ready-to-show");
    win.destroyed = true;
    win.emit("closed");
    capture.resolve();
    await settled();
    expect(steps).toEqual(["draw hidden"]);
  });
});

describe("desktop window state", () => {
  it("rejects corrupt and incomplete saved state", () => {
    expect(parseWindowState("not json")).toBeNull();
    expect(parseWindowState({ bounds: { x: 1, y: 2, width: 0, height: 700 } })).toBeNull();
    expect(parseWindowState({ bounds: { x: 1, y: 2, width: 1000 } })).toBeNull();
  });

  it("restores a reachable window on the display where it was saved", () => {
    expect(
      resolveWindowState(
        { bounds: { x: -1500, y: 40, width: 1200, height: 760 }, maximized: true },
        [primary, left],
      ),
    ).toEqual({ bounds: { x: -1500, y: 40, width: 1200, height: 760 }, maximized: true });
  });

  it("centers an off-screen window on the primary display and clamps its size", () => {
    expect(
      resolveWindowState(
        { bounds: { x: 7000, y: 7000, width: 4000, height: 200 }, maximized: false },
        [primary, left],
      ),
    ).toEqual({ bounds: { x: 0, y: 300, width: 1920, height: 480 }, maximized: false });
  });

  it("uses safe default dimensions when there is no saved state", () => {
    expect(resolveWindowState(null, [primary])).toEqual({
      bounds: { width: 1440, height: 920 },
      maximized: false,
    });
  });

  it("bounds native unread counts", () => {
    expect(normalizeUnreadCount(-4)).toBe(0);
    expect(normalizeUnreadCount(3.9)).toBe(3);
    expect(normalizeUnreadCount(10_000)).toBe(999);
    expect(normalizeUnreadCount("3")).toBe(0);
  });
});
