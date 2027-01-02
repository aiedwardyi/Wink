import assert from "node:assert/strict";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { request } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import { contextMenuTemplate } from "./context-menu.mjs";
import { translate } from "./i18n.mjs";
import { saveImageCopy } from "./open-file.mjs";
import { loadOrCreateIdentity } from "../server/phone-relay/store.ts";
import { tailscaleCommands } from "../shared/tailscale-commands.mjs";

const require = createRequire(import.meta.url);
const { ownRelayLabel, DEVICE_WINDOW_PARTITION, PHONE_COOKIE, relayHandOff, relayHandOffReady, deviceConnectingPage, deviceLinkPage, deviceLinkedFileName, devicePickTarget, deviceTailnet, deviceUnreachablePage, deviceWindowName, deviceWindowTitle, deviceWindowUrl, normalizedHost, openOrFocus, readyRelayDeviceUrl, relayDeviceUrl, saveDeviceLinkedFile, selfHostFromStatus, tailnetFromStatus, watchDeviceLoad } = require("./device-window.cjs");
const { revealWindow } = require("./window-state.cjs");
const { sameDesktopViewerOrigin } = require("./desktop-viewer.cjs");
const { nativePageLook } = require("./skin-overlay.cjs");
const LOOK = nativePageLook("precision", "sans-serif", "");

function openDeviceWindowSource(main) {
  const start = main.indexOf("function openDeviceWindow");
  const end = main.indexOf('ipcMain.on("screen:preview-intent"', start + 1);
  assert.ok(start >= 0 && end > start, "openDeviceWindow slice bounds not found");
  return main.slice(start, end);
}

// Run the real device-window listener without opening a native window or menu.
function remoteImageMenu({ canceled = false, status = 200 } = {}) {
  const source = openDeviceWindowSource(readFileSync(new URL("./main.mjs", import.meta.url), "utf8"));
  const listener = /win\.webContents\.on\("context-menu", ([\s\S]*?\n    \})\);/.exec(source)?.[1];
  assert.ok(listener, "remote device windows must register a context-menu listener");
  const copies = [], fetches = [], writes = [], errors = [], popups = [], links = [];
  const bytes = Buffer.from("remote image bytes");
  const devices = {
    async fetch(url) {
      assert.equal(this, devices, "fetch must use the remote cookie session");
      fetches.push(url);
      return new Response(bytes, { status });
    },
  };
  const win = { webContents: { copyImageAt: (...point) => copies.push(point) } };
  let items;
  const callback = vm.runInNewContext(`(${listener})`, {
    win, devices, contextMenuTemplate, nativeText: (key) => key,
    clipboard: { writeText: (href) => links.push(href) },
    Menu: { buildFromTemplate: (template) => { items = template; return { popup: (options) => popups.push(options) }; } },
    app: { getPath: () => "downloads" },
    dialog: { showSaveDialog: async () => ({ canceled, filePath: "saved.png" }), showMessageBox: async (parent, opts) => errors.push([parent, { ...opts }]) },
    saveImageCopy: (url, options) => saveImageCopy(url, { ...options, fsp: { writeFile: async (...args) => writes.push(args) } }),
  });
  return { callback, win, copies, fetches, writes, errors, popups, bytes, links, items: () => items };
}

const remoteImageParams = { mediaType: "image", srcURL: "https://home.tail1234.ts.net/api/attachments/shot.png", x: 32, y: 47, frame: {} };

test("remote image menu copies the clicked chat or viewer image", () => {
  const menu = remoteImageMenu();
  menu.callback({}, remoteImageParams);
  assert.deepEqual(menu.items().map((item) => item.label), ["native.copyImage", "native.saveImage"]);
  menu.items()[0].click();
  assert.deepEqual(menu.copies, [[32, 47]]);
  assert.equal(menu.popups[0].window, menu.win);
  assert.equal(menu.popups[0].frame, remoteImageParams.frame);
});

test("remote image menu saves through its authenticated cookie session", async () => {
  const menu = remoteImageMenu();
  menu.callback({}, remoteImageParams);
  await menu.items()[1].click();
  assert.deepEqual(menu.fetches, [remoteImageParams.srcURL]);
  assert.equal(menu.writes[0][0], "saved.png");
  assert.deepEqual(Buffer.from(menu.writes[0][1]), menu.bytes);
});

test("remote image menu cancellation fetches and writes nothing", async () => {
  const menu = remoteImageMenu({ canceled: true });
  menu.callback({}, remoteImageParams);
  await menu.items()[1].click();
  assert.deepEqual(menu.fetches, []);
  assert.deepEqual(menu.writes, []);
});

test("remote image menu reports download failures without writing", async () => {
  const menu = remoteImageMenu({ status: 401 });
  menu.callback({}, remoteImageParams);
  await menu.items()[1].click();
  assert.deepEqual(menu.writes, []);
  assert.deepEqual(menu.errors, [[menu.win, { type: "warning", title: "native.saveCopyFailed", message: "native.saveCopyFailedBody", detail: "That image could not be downloaded (401)" }]]);
});

test("remote image menu ignores non-image targets", () => {
  const menu = remoteImageMenu();
  menu.callback({}, { mediaType: "none", selectionText: "remote text" });
  assert.equal(menu.items(), undefined);
  assert.deepEqual(menu.popups, []);
});

test("remote device chat link menu copies the url", () => {
  const menu = remoteImageMenu();
  const href = "https://example.com/guide";
  menu.callback({}, {
    mediaType: "none",
    linkURL: href,
    isEditable: false,
    misspelledWord: "",
    selectionText: "",
    dictionarySuggestions: [],
    editFlags: { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: true },
    frame: { id: 1 },
  });
  assert.equal(menu.items()[0].label, "native.copyLink");
  menu.items()[0].click();
  assert.deepEqual(menu.links, [href]);
  assert.equal(menu.popups[0].window, menu.win);
  assert.equal(menu.popups[0].frame.id, 1);
});

class FakeWindow extends EventEmitter {
  destroyed = false;
  minimized = false;
  focused = 0;
  isDestroyed() {
    return this.destroyed;
  }
  isMinimized() {
    return this.minimized;
  }
  restore() {
    this.minimized = false;
  }
  focus() {
    this.focused += 1;
  }
  close() {
    this.destroyed = true;
    this.emit("closed");
  }
}

class FakeWebContents extends EventEmitter {
  destroyed = false;
  crashed = false;
  url = "";
  loads = [];
  isDestroyed() {
    return this.destroyed;
  }
  isCrashed() {
    return this.crashed;
  }
  getURL() {
    return this.url;
  }
  loadURL(target) {
    this.loads.push(target);
    return Promise.resolve();
  }
}

const URL_ = "https://home.tail1234.ts.net/";

test("paints the named connecting page before showing or contacting the PC", async () => {
  const { deviceConnectingPage, startDeviceWindow } = require("./device-window.cjs");
  const loading = deviceConnectingPage({ title: "Wink - Studio", heading: "Connecting to Studio", look: nativePageLook("github-dimmed", "sans-serif", "") });
  const html = decodeURIComponent(loading);
  assert.ok(html.includes("Connecting to Studio"));
  assert.ok(html.includes("background:#22272e"));
  const steps = [];
  const webContents = new EventEmitter();
  const { promise: loadingDone, resolve: finishLoading } = Promise.withResolvers();
  const win = {
    webContents, isDestroyed: () => false, show: () => steps.push("show"),
    loadURL: async (url) => {
      steps.push(url);
      if (url === loading) await loadingDone;
    },
  };
  const start = startDeviceWindow(win, loading, URL_, "linux");
  assert.deepEqual(steps, [loading]);
  webContents.emit("dom-ready");
  assert.deepEqual(steps, [loading, "show"]);
  finishLoading();
  await start;
  assert.deepEqual(steps, [loading, "show", URL_]);
  const failure = decodeURIComponent(deviceUnreachablePage({ host: "home.ts.net", title: "Wink", heading: "Offline", retry: "Retry", look: nativePageLook("github-dimmed", "sans-serif", "") }));
  assert.ok(failure.includes("background:#22272e"));
});

test("shows the window and loads the PC after the connecting load rejects", async () => {
  const { startDeviceWindow } = require("./device-window.cjs");
  const steps = [];
  const win = {
    webContents: new EventEmitter(),
    isDestroyed: () => false,
    show: () => steps.push("show"),
    loadURL: async (url) => {
      steps.push(url);
      if (url === "data:connecting") throw Object.assign(new Error("ERR_ABORTED"), { errno: -3 });
    },
  };
  await startDeviceWindow(win, "data:connecting", URL_, "linux");
  assert.deepEqual(steps, ["data:connecting", "show", URL_]);
});

for (const fails of [false, true]) {
  test(`on Windows, asks the PC right away and shows its window ${fails ? "when the connecting page fails" : "once a page is drawn"}`, async () => {
    const { startDeviceWindow } = require("./device-window.cjs");
    const steps = [];
    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { capturePage: async () => void steps.push("drawn") }),
      isDestroyed: () => false,
      show: () => steps.push("show"),
      loadURL: async (url) => {
        steps.push(url);
        if (fails && url === "data:connecting") throw new Error("ERR_ABORTED");
      },
    });
    void startDeviceWindow(win, "data:connecting", URL_, "win32");
    win.webContents.emit("dom-ready");
    await new Promise(setImmediate);
    if (fails) return assert.deepEqual(steps, ["data:connecting", "show", URL_]);
    assert.deepEqual(steps, ["data:connecting", URL_], "an undrawn page shows the browser's own canvas");
    win.emit("ready-to-show");
    await new Promise(setImmediate);
    assert.deepEqual(steps, ["data:connecting", URL_, "drawn", "show"]);
  });
}

test("help and Retry meet 4.5:1 contrast in every skin", () => {
  const { SKIN_CHROME } = require("./skin-overlay.cjs");
  const luminance = (hex) => {
    const rgb = hex.length === 4 ? hex.slice(1).split("").map((value) => value + value).join("") : hex.slice(1);
    const [r, g, b] = rgb.match(/../g).map((value) => parseInt(value, 16) / 255)
      .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
  const failures = [];
  for (const [name, chrome] of Object.entries(SKIN_CHROME)) {
    const html = decodeURIComponent(deviceUnreachablePage({ host: "home.ts.net", title: "Wink", heading: "Offline", help: "Check the PC", retry: "Retry", look: nativePageLook(name, "sans-serif", "") }));
    const help = /<p style="[^"]*color:(#[a-f0-9]+)/i.exec(html)[1];
    const button = /<button style="[^"]*background:(#[a-f0-9]+);color:(#[a-f0-9]+)/i.exec(html);
    for (const [part, ratio] of [["help", contrast(help, chrome.color)], ["Retry text", contrast(button[2], button[1])], ["Retry surface", contrast(button[1], chrome.color)]]) {
      if (ratio < 4.5) failures.push(`${name} ${part}: ${ratio.toFixed(2)}`);
    }
  }
  assert.deepEqual(failures, []);
});

function watched() {
  const webContents = new FakeWebContents();
  const logs = [];
  const timers = { tick: null, cleared: 0, hung: null };
  const deferred = [];
  const watch = watchDeviceLoad(webContents, {
    host: "home.tail1234.ts.net",
    url: URL_,
    failurePage: "data:failure",
    log: (line) => logs.push(line),
    setInterval: (fn) => (timers.tick = fn),
    clearInterval: () => {
      timers.tick = null;
      timers.cleared += 1;
    },
    setTimeout: (fn, ms) => (timers.hung = { fn, ms }),
    clearTimeout: (handle) => {
      if (handle === timers.hung) timers.hung = null;
    },
    defer: (fn) => deferred.push(fn),
  });
  return { webContents, logs, timers, watch, deferred };
}

test("shows the unreachable page and logs the host once on a failed load", () => {
  const { webContents, logs, timers } = watched();
  webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", `${URL_}remote?key=${"a".repeat(64)}`, true);
  assert.deepEqual(webContents.loads, ["data:failure"]);
  assert.deepEqual(logs, ["device window home.tail1234.ts.net: did-fail-load -105 ERR_NAME_NOT_RESOLVED"]);
  timers.tick();
  webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", URL_, true);
  assert.equal(logs.length, 1);
  assert.deepEqual(webContents.loads, ["data:failure", URL_, "data:failure"]);
});

test("ignores aborted, subframe and failure page loads", () => {
  const { webContents, logs } = watched();
  webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", URL_, true);
  webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", URL_, false);
  webContents.emit("did-fail-load", {}, -2, "FAILED", "data:failure", true);
  webContents.emit("render-process-gone", {}, { reason: "clean-exit" });
  assert.deepEqual(webContents.loads, []);
  assert.deepEqual(logs, []);
});

test("shows the unreachable page when the PC page crashes or hangs", () => {
  for (const [event, details, line] of [
    ["render-process-gone", { reason: "crashed" }, "render-process-gone crashed"],
    ["unresponsive", undefined, "unresponsive"],
  ]) {
    const { webContents, logs, deferred } = watched();
    webContents.emit(event, {}, details);
    if (event === "render-process-gone") {
      assert.deepEqual(webContents.loads, []);
      deferred.shift()();
    }
    assert.deepEqual(webContents.loads, ["data:failure"]);
    assert.deepEqual(logs, [`device window home.tail1234.ts.net: ${line}`]);
  }
});

test("shows the unreachable page when nothing commits 8 s after open", () => {
  const { webContents, logs, timers } = watched();
  assert.equal(timers.hung?.ms, 8_000);
  timers.hung.fn();
  assert.deepEqual(webContents.loads, ["data:failure"]);
  assert.deepEqual(logs, ["device window home.tail1234.ts.net: no page after 8 s"]);
  webContents.emit("did-navigate", {}, "data:failure", -1);
  timers.tick();
  assert.deepEqual(webContents.loads, ["data:failure", URL_]);
  webContents.emit("did-navigate", {}, URL_, 200);
  assert.equal(timers.tick, null);
});

test("a page that commits in time or a closed window cancels the 8 s check", () => {
  for (const settle of [(webContents) => webContents.emit("did-navigate", {}, URL_, 200), (webContents) => webContents.emit("destroyed")]) {
    const { webContents, timers } = watched();
    settle(webContents);
    assert.equal(timers.hung, null);
  }
});

test("the 8 s check leaves an earlier failure alone", () => {
  const { webContents, logs, timers } = watched();
  webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", URL_, true);
  timers.hung.fn();
  assert.deepEqual(webContents.loads, ["data:failure"]);
  assert.equal(logs.length, 1);
});

test("a PC's own 403 shows the unreachable page and keeps retrying, whenever its page commits", () => {
  for (const commitFirst of [false, true]) {
    const { webContents, logs, timers, watch } = watched();
    if (commitFirst) webContents.emit("did-navigate", {}, URL_, 403);
    watch.refused(URL_);
    if (!commitFirst) webContents.emit("did-navigate", {}, URL_, 403);
    webContents.emit("did-navigate", {}, "data:failure", -1);
    assert.deepEqual(webContents.loads, ["data:failure"]);
    assert.deepEqual(logs, ["device window home.tail1234.ts.net: refused 403"]);
    timers.tick();
    watch.refused(URL_);
    webContents.emit("did-navigate", {}, URL_, 403);
    webContents.emit("did-navigate", {}, "data:failure", -1);
    assert.ok(timers.tick);
    assert.equal(logs.length, 1);
    timers.tick();
    webContents.emit("did-navigate", {}, URL_, 200);
    assert.equal(timers.tick, null);
  }
});

test("ignores a 403 from another origin", () => {
  const { webContents, logs, watch } = watched();
  watch.refused("https://work.tail1234.ts.net/");
  assert.deepEqual(webContents.loads, []);
  assert.deepEqual(logs, []);
});

test("an error answer shows the unreachable page and keeps retrying, as a closed Wink behind Tailscale Serve gives", () => {
  for (const code of [502, 500, 404]) {
    const { webContents, logs, timers } = watched();
    webContents.emit("did-navigate", {}, URL_, code);
    webContents.emit("did-navigate", {}, "data:failure", -1);
    assert.deepEqual(webContents.loads, ["data:failure"]);
    assert.deepEqual(logs, [`device window home.tail1234.ts.net: answered ${code}`]);
    timers.tick();
    webContents.emit("did-navigate", {}, URL_, code);
    webContents.emit("did-navigate", {}, "data:failure", -1);
    assert.ok(timers.tick);
    assert.equal(logs.length, 1);
    timers.tick();
    webContents.emit("did-navigate", {}, URL_, 200);
    assert.equal(timers.tick, null);
  }
});

test("a 401 answer is left to the link page", () => {
  const { webContents, logs } = watched();
  webContents.emit("did-navigate", {}, URL_, 401);
  assert.deepEqual(webContents.loads, []);
  assert.deepEqual(logs, []);
});

test("retries every 10 s for 2 min, then stops", () => {
  const { webContents, timers } = watched();
  webContents.emit("did-fail-load", {}, -118, "ERR_CONNECTION_TIMED_OUT", URL_, true);
  let retries = 0;
  while (timers.tick) {
    timers.tick();
    retries += 1;
  }
  assert.equal(retries, 12);
  assert.equal(webContents.loads.filter((load) => load === URL_).length, 12);
});

test("a successful load stops retrying and a later failure logs again", () => {
  const { webContents, logs, timers } = watched();
  webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", URL_, true);
  webContents.emit("did-navigate", {}, "data:failure");
  assert.ok(timers.tick);
  webContents.emit("did-navigate", {}, URL_);
  assert.equal(timers.tick, null);
  webContents.emit("unresponsive");
  assert.equal(logs.length, 2);
  assert.ok(timers.tick);
});

test("stops retrying when the PC asks to link this device", () => {
  const { webContents, timers } = watched();
  webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", URL_, true);
  webContents.emit("did-navigate", {}, "data:failure");
  timers.tick();
  webContents.emit("did-navigate", {}, "data:link");
  assert.equal(timers.tick, null);
});

test("stops retrying when the window closes", () => {
  const { webContents, timers } = watched();
  webContents.emit("unresponsive");
  webContents.emit("destroyed");
  assert.equal(timers.tick, null);
});

test("reopening a failed or blank PC window reloads it", () => {
  const { webContents, watch } = watched();
  webContents.url = URL_;
  watch.reloadIfStuck();
  assert.deepEqual(webContents.loads, []);
  webContents.url = "";
  watch.reloadIfStuck();
  assert.deepEqual(webContents.loads, [URL_]);
  webContents.url = URL_;
  webContents.crashed = true;
  watch.reloadIfStuck();
  webContents.crashed = false;
  webContents.emit("unresponsive");
  webContents.url = "data:failure";
  watch.reloadIfStuck();
  assert.deepEqual(webContents.loads, [URL_, URL_, "data:failure", URL_]);
});

test("opening an open PC window runs its refresh", () => {
  const windows = new Map();
  const refreshed = [];
  const first = openOrFocus(windows, "https://home.ts.net", () => new FakeWindow(), (win) => refreshed.push(win));
  assert.deepEqual(refreshed, []);
  openOrFocus(windows, "https://home.ts.net", () => new FakeWindow(), (win) => refreshed.push(win));
  assert.deepEqual(refreshed, [first]);
});

test("unreachable page retries only the PC's own origin", () => {
  const page = decodeURIComponent(deviceUnreachablePage({ host: "home.ts.net", title: "t", heading: "<b>", retry: "Retry", look: LOOK }));
  assert.ok(page.startsWith("data:text/html"));
  assert.ok(page.includes('const host="home.ts.net"'));
  assert.ok(page.includes('location.assign("https://"+host+"/")'));
  assert.ok(page.includes("&lt;b&gt;"));
  assert.equal(page.includes("key"), false);
});

test("opens a PC over HTTPS on its tailnet host only", () => {
  const tailnet = deviceTailnet("laptop.tail1234.ts.net");
  assert.equal(deviceWindowUrl(" Home.tail1234.ts.net ", tailnet).toString(), "https://home.tail1234.ts.net/");
  assert.equal(deviceWindowUrl("work.tail1234.ts.net", tailnet).toString(), "https://work.tail1234.ts.net/");
  for (const bad of ["", "localhost", "home.ts.net/evil", "user@home.ts.net", "home.ts.net:8799", "javascript:alert(1)", "example.com", "ts.net.example.com", "ts.net", 42]) {
    assert.throws(() => deviceWindowUrl(bad, tailnet), /invalid/);
  }
});

test("refuses a public Funnel host on another tailnet", () => {
  const tailnet = deviceTailnet("laptop.tail1234.ts.net");
  for (const bad of ["attacker.other-tailnet.ts.net", "tail1234.ts.net", "a.b.tail1234.ts.net", "home.tail1234.ts.net.evil.ts.net"]) {
    assert.throws(() => deviceWindowUrl(bad, tailnet), /invalid/);
  }
});

test("fails closed without this PC's tailnet", () => {
  for (const local of [undefined, "", "laptop", "tail1234.ts.net", "laptop.example.com"]) {
    assert.equal(deviceTailnet(local), "");
  }
  assert.throws(() => deviceWindowUrl("home.tail1234.ts.net", ""), /invalid/);
});

const LABEL = "abcdefghijklmnop";
const RELAY_PC = `${LABEL}.wink.test`;

// Runs main's real openDeviceWindow with no window, browser or tailscale call.
function openDevice({ teamRelay = "wink.test", tailnet = "", request, browse, externalError, cookies = [], relayCookies = [], roster = [], remote = [] } = {}) {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const helpers = main.slice(main.indexOf("async function deviceData("), main.indexOf("// The PC's login cookie"));
  const external = [], windows = [], pages = [], saved = [], logs = [];
  let listener, title, closed = false, shown = 0;
  const contents = new EventEmitter(), events = new EventEmitter();
  const offline = async () => { throw new TypeError("no network in tests"); };
  const win = {
    show: () => void shown++,
    focus: () => {},
    webContents: {
      id: 1,
      session: { webRequest: { onCompleted: (_filter, callback) => { listener = callback; } } },
      getURL: () => pages.at(-1),
      on: contents.on.bind(contents),
      setWindowOpenHandler: () => {},
    },
    on: events.on.bind(events),
    setTitle: (value) => { title = value; },
    once: () => {},
    off: () => {},
    close: () => { closed = true; },
    isMinimized: () => false,
    isDestroyed: () => closed,
    loadURL: async (url) => {
      pages.push(url);
      contents.emit("did-navigate", {}, url, 200);
    },
  };
  const open = vm.runInNewContext(`${helpers}\n(async ${openDeviceWindowSource(main)})`, {
    GOOGLE_CLIENT: teamRelay ? { id: "id", secret: "secret", teamRelay } : null,
    shell: { openExternal: async (url) => {
      if (externalError) throw externalError;
      external.push(url);
      void browse?.(url);
    } },
    localTailnet: async () => tailnet,
    AbortSignal, SERVER_PORT: 8799, serverToken: "local",
    fetch: async (href, options) => Response.json({ devices: href === "http://127.0.0.1:8799/api/devices" && options.headers.Authorization === "Bearer local" ? roster : [] }),
    session: { fromPartition: (name) => ({
      fetch: async (href, options) => Response.json({ devices: href === `https://${RELAY_PC}/api/devices` && !options.headers ? remote : [] }),
      cookies: {
        get: async ({ url }) => (name !== DEVICE_WINDOW_PARTITION ? [] : url === "https://home.tail1234.ts.net" ? cookies : url === `https://${RELAY_PC}` ? relayCookies : []),
        set: async (cookie) => void saved.push([name, cookie]),
      },
    }) },
    readyRelayDeviceUrl: (host, base) => readyRelayDeviceUrl(host, base, request),
    relayHandOffReady: (origin) => relayHandOffReady(origin, request ?? offline),
    relayHandOff: (origin, options) => relayHandOff(origin, { ...options, request: request ?? offline, wait: (ms) => (ms > 60_000 ? new Promise(() => {}) : Promise.resolve()) }),
    PHONE_COOKIE, os: { hostname: () => "Laptop" }, URL, AbortController,
    relayDeviceUrl,
    deviceWindowUrl,
    revealWindow,
    openOrFocus: (byOrigin, key, create, refresh) => openOrFocus(byOrigin, key, () => {
      windows.push(key);
      return create();
    }, refresh),
    process: { platform: "win32" }, pointDevicePreferences: () => ({}), watchPointDevice() {},
    deviceWindows: new Map(),
    deviceLinkPages: new WeakMap(),
    devicePairing: new WeakMap(),
    deviceLoads: new Map(),
    deviceWindowName, deviceWindowTitle, normalizedHost, deviceLinkPage, deviceUnreachablePage, sameDesktopViewerOrigin,
    nativeLook: () => LOOK, app: { isPackaged: true, getPath: () => "" },
    serveNativeFonts: () => {}, FONTS_DIR: "",
    BrowserWindow: function (options) { title = options.title; return win; }, desktopViewerWindowOptions: () => ({}),
    WINDOW_ICON: "", verifyProbe: null, DEVICE_WINDOW_PARTITION, nativeText: (key, vars) => vars ? translate("en", key, vars) : key,
    setDevicePermissions: () => {}, keepFrames: () => {}, deviceOrigin: null, micAllowed: null,
    watchDeviceLoad: () => ({ reloadIfStuck() {} }), slog: (line) => void logs.push(line), deviceConnectingPage,
    startDeviceWindow: async (window, loading, url) => {
      await window.loadURL(url ?? loading);
      if (!url) window.show();
    },
    uiLocale: () => "ko",
  });
  async function complete(statusCode, url = "https://home.tail1234.ts.net/api/bots") {
    listener?.({ statusCode, url, resourceType: "xhr", webContentsId: 1 });
    await new Promise(setImmediate);
  }
  const pageTitle = () => events.emit("page-title-updated", { preventDefault() {} });
  return { open, external, windows, pages, saved, logs, complete, pageTitle, title: () => title, closed: () => closed, shown: () => shown };
}

/** Lets a window's background sign-in run until `done`, or a moment when there is nothing to wait on. */
async function settle(done) {
  for (let i = 0; i < (done ? 400 : 20) && !done?.(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

const PHONE_TOKEN = `wkd_${"t".repeat(43)}`;

/**
 * A relay PC whose Wink takes the app hand-off, and the browser that signs in to it: the browser takes a
 * one-time code to the port in the link, and the PC answers `claimed` to a claim signed by the link's key.
 */
function handOffPc({ ready = 204, claimed = () => Response.json({ ok: true, phone: { id: "p1", name: "Laptop" }, token: PHONE_TOKEN }) } = {}) {
  const calls = [], codes = new Map(), loopback = [];
  const browse = async (href) => {
    const link = new URL(href);
    if (link.pathname !== "/pair" || !link.searchParams.has("app")) return;
    const code = randomBytes(32).toString("base64url");
    codes.set(code, link.searchParams.get("app"));
    const back = `http://127.0.0.1:${link.searchParams.get("port")}/?code=${code}`;
    const sent = [back, 0, ""];
    loopback.push(sent);
    const answer = await fetch(back);
    sent[2] = await answer.text();
    sent[3] = answer.headers.get("content-security-policy");
    sent[1] = answer.status;
  };
  const request = async (url, init) => {
    calls.push({ url: url.href, method: init.method, body: init.body, redirect: init.redirect });
    if (url.pathname !== "/api/phone/app-claim") return new Response(null, { status: 404 });
    if (init.method === "HEAD") return new Response(null, { status: ready });
    const { code, nonce, proof } = JSON.parse(init.body);
    const key = codes.get(code);
    const signed = key && verify(null, Buffer.from(`wink-app-claim/1\0${url.host}\0${code}\0${nonce}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" }), Buffer.from(proof, "base64url"));
    if (!signed) return Response.json({ error: "no-sign-in" }, { status: 404 });
    return claimed();
  };
  return { request, browse, calls, loopback };
}

async function assertRefused(hosts) {
  for (const host of hosts) {
    assert.equal(relayDeviceUrl(host, "wink.test"), "", JSON.stringify(host));
    const device = openDevice();
    assert.equal(await device.open(host, "Home"), false, JSON.stringify(host));
    assert.deepEqual(device.external, []);
  }
}

test("a relay PC whose Wink can't hand a sign-in to the app still opens in the default browser", async () => {
  for (const ready of [404, 409, 503]) {
    const pc = handOffPc({ ready });
    const device = openDevice({ request: pc.request });
    assert.equal(await device.open(RELAY_PC, "Home"), true);
    assert.deepEqual(device.external, [`https://${RELAY_PC}/pair?g=1`]);
    assert.deepEqual(device.windows, []);
    assert.deepEqual(pc.calls.map((call) => [call.url, call.method]), [[`https://${RELAY_PC}/api/phone/app-claim`, "HEAD"]]);
    assert.deepEqual(device.logs, [`device window ${RELAY_PC}: browser`]);
  }
});

test("an unreachable relay PC opens the Can't reach window, not the browser", async () => {
  // PAIR-LINK #1: a PC whose Wink isn't on the relay answers a TLS alert, which isn't an older Wink.
  const device = openDevice();
  assert.equal(await device.open(RELAY_PC, "Work"), true);
  await settle();
  assert.deepEqual(device.external, []);
  assert.deepEqual(device.windows, [`https://${RELAY_PC}`]);
  // It loads the PC itself, whose failed load lands on the Can't reach page with Retry; no sign-in starts.
  assert.deepEqual(device.pages, [`https://${RELAY_PC}/`]);
  assert.deepEqual(device.logs, [`device window ${RELAY_PC}: unreachable`]);
});

test("a relay-only PC opens in the Wink window, signed in once through the browser", async () => {
  const pc = handOffPc();
  const device = openDevice({ request: pc.request, browse: pc.browse });
  assert.equal(await device.open(RELAY_PC, "Home"), true);
  await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/` && pc.loopback[0]?.[1]);
  assert.deepEqual(device.windows, [`https://${RELAY_PC}`]);
  assert.equal(device.external.length, 1);
  const opened = new URL(device.external[0]);
  assert.equal(`${opened.origin}${opened.pathname}`, `https://${RELAY_PC}/pair`);
  assert.deepEqual([...opened.searchParams.keys()], ["g", "app", "port"]);
  assert.match(opened.searchParams.get("app"), /^[A-Za-z0-9_-]{43}$/);
  // The browser's code reached this app's loopback, whose answer tells the tab Wink is open.
  assert.deepEqual(pc.loopback.map(([url, status]) => [new URL(url).host, status]), [[`127.0.0.1:${opened.searchParams.get("port")}`, 200]]);
  const done = pc.loopback[0][2];
  assert.equal(pc.loopback[0][3], "default-src 'none'; style-src 'unsafe-inline'");
  assert.match(done, /<html lang="ko">/);
  assert.match(done, /<main[^>]*><svg[^>]*aria-label="Wink".*?<\/svg><h1[^>]*><svg[^>]*aria-hidden="true".*?<\/svg>packaged\.deviceTabOpen<\/h1><p[^>]*>packaged\.deviceTabClose<\/p><\/main>/);
  assert.doesNotMatch(done, /google\.failedHint|<script|<button/);
  const claims = pc.calls.filter((call) => call.method === "POST");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].url, `https://${RELAY_PC}/api/phone/app-claim`);
  assert.equal(claims[0].redirect, "error");
  const body = JSON.parse(claims[0].body);
  assert.deepEqual(Object.keys(body), ["code", "nonce", "proof", "name"]);
  assert.equal(body.name, "Laptop");
  assert.equal(body.code, new URL(pc.loopback[0][0]).searchParams.get("code"));
  assert.deepEqual(device.saved, [[DEVICE_WINDOW_PARTITION, {
    url: `https://${RELAY_PC}/`, name: "__Host-wink_phone", value: PHONE_TOKEN, path: "/", secure: true, httpOnly: true, sameSite: "lax",
    expirationDate: device.saved[0][1].expirationDate,
  }]]);
  assert.equal(device.pages.at(-1), `https://${RELAY_PC}/`);
  assert.ok(device.shown() >= 1);
});

test("a lost claim body signs the Wink window in without falling back to the browser", async () => {
  const pc = handOffPc();
  let claims = 0;
  const device = openDevice({ browse: pc.browse, request: async (url, init) => {
    const response = await pc.request(url, init);
    if (init.method !== "POST" || ++claims !== 1) return response;
    const body = new ReadableStream({ start: (stream) => stream.error(new TypeError("connection closed")) });
    return new Response(body, { status: response.status });
  } });
  assert.equal(await device.open(RELAY_PC, "Home"), true);
  await settle(() => device.closed() || device.pages.at(-1) === `https://${RELAY_PC}/`);
  assert.equal(device.external.length, 1);
  assert.equal(device.closed(), false);
  assert.equal(device.pages.at(-1), `https://${RELAY_PC}/`);
  assert.equal(device.saved.length, 1);
  assert.equal(claims, 2);
});

test("Tailscale off: a PC with a tailnet and a relay host opens over the relay, not Settings", async () => {
  // SIGNIN-HARD M4: a fresh entry keeps both addresses; with no local tailnet the click used to answer false.
  const pc = handOffPc();
  const device = openDevice({ request: pc.request, relayCookies: [{ name: PHONE_COOKIE }] });
  assert.equal(await device.open("home.tail1234.ts.net", "Home", RELAY_PC), true);
  await settle();
  assert.deepEqual(device.windows, [`https://${RELAY_PC}`]);
  // Signed in once already: no browser, no claim, straight to Home.
  assert.deepEqual(device.external, []);
  assert.deepEqual(pc.calls, []);
  assert.deepEqual(device.pages, [`https://${RELAY_PC}/`]);
});

test("Tailscale off with a relay host Home hasn't signed in yet signs in through the browser", async () => {
  const pc = handOffPc();
  const device = openDevice({ request: pc.request, browse: pc.browse });
  assert.equal(await device.open("home.tail1234.ts.net", "Home", RELAY_PC), true);
  await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/`);
  assert.deepEqual(device.windows, [`https://${RELAY_PC}`]);
  assert.match(device.external[0], new RegExp(`^https://${RELAY_PC}/pair\\?g=1&app=`));
  assert.equal(device.pages.at(-1), `https://${RELAY_PC}/`);
});

test("Tailscale off and no relay host still sends the click to Settings", async () => {
  const device = openDevice();
  assert.equal(await device.open("home.tail1234.ts.net", "Home"), false);
  assert.equal(await device.open("home.tail1234.ts.net", "Home", `${LABEL}.other.test`), false);
  assert.deepEqual(device.external, []);
  assert.deepEqual(device.windows, []);
});

test("a refused hand-off falls back to the browser and closes the window", async () => {
  const pc = handOffPc({ claimed: () => Response.json({ error: "google-unavailable" }, { status: 409 }) });
  const device = openDevice({ request: pc.request, browse: pc.browse });
  assert.equal(await device.open(RELAY_PC, "Home"), true);
  await settle(() => device.closed());
  assert.equal(device.external.length, 2);
  assert.equal(device.external[1], `https://${RELAY_PC}/pair?g=1`);
  assert.equal(device.closed(), true);
  assert.deepEqual(device.saved, []);
});

test("a browser that can't open leaves the window on the Can't reach page", async () => {
  const pc = handOffPc();
  const device = openDevice({ request: pc.request, externalError: new Error("browser unavailable") });
  assert.equal(await device.open(RELAY_PC, "Home"), true);
  await settle();
  assert.match(device.pages.at(-1), /^data:text\/html/);
  assert.match(decodeURIComponent(device.pages.at(-1)), /packaged\.deviceRelayUnreachableHelp/);
  assert.equal(device.closed(), false);
  assert.deepEqual(device.saved, []);
});

test("a never-signed-in tailnet PC with a ready relay opens the Wink window and hands off through the browser", async () => {
  // PAIR-LINK #2: this click used to open only a browser tab, so from inside Wink nothing happened.
  const pc = handOffPc();
  const device = openDevice({ tailnet: "tail1234.ts.net", request: pc.request, browse: pc.browse });
  assert.equal(await device.open("home.tail1234.ts.net", "Home", RELAY_PC), true);
  await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/`);
  assert.equal(device.windows.length, 1);
  assert.deepEqual(device.windows, [`https://${RELAY_PC}`]);
  assert.equal(device.title(), "Wink - Home");
  assert.ok(new URL(device.external[0]).searchParams.has("app"));
  assert.equal(device.external.length, 1);
  assert.equal(device.pages.at(-1), `https://${RELAY_PC}/`);
  assert.deepEqual(device.logs, [`device window ${RELAY_PC}: window`]);
});

test("a never-pasted tailnet PC whose older relay Wink can't hand off keeps the browser", async () => {
  const requests = [];
  const device = openDevice({ tailnet: "tail1234.ts.net", request: async (url, init) => {
    requests.push([url.href, init.method, init.redirect]);
    return new Response(null, { status: url.pathname === "/api/phone/app-claim" ? 404 : 204 });
  } });
  assert.equal(await device.open("home.tail1234.ts.net", "Home", RELAY_PC), true);
  assert.deepEqual(device.external, [`https://${RELAY_PC}/pair?g=1`]);
  assert.deepEqual(device.windows, []);
  assert.deepEqual(device.pages, []);
  assert.deepEqual(requests, [
    [`https://${RELAY_PC}/api/phone/app-claim`, "HEAD", "error"],
    [`https://${RELAY_PC}/api/phone/google/start`, "HEAD", "error"],
  ]);
  assert.deepEqual(device.logs, ["device window home.tail1234.ts.net: browser"]);
});

test("a paired PC opens its window with no relay check", async () => {
  let requested = false;
  const device = openDevice({ tailnet: "tail1234.ts.net", cookies: [{ name: "remote" }], request: async () => { requested = true; } });
  assert.equal(await device.open("home.tail1234.ts.net", "Home", RELAY_PC), true);
  await device.complete(200);
  assert.equal(requested, false);
  assert.deepEqual(device.external, []);
  assert.deepEqual(device.windows, ["https://home.tail1234.ts.net"]);
  assert.deepEqual(device.pages, ["https://home.tail1234.ts.net/"]);
});

test("checks the Google relay when a login cookie Home no longer takes gets a same-origin 401", async () => {
  const requests = [];
  const device = openDevice({ tailnet: "tail1234.ts.net", cookies: [{ name: "remote" }], request: async (url, init) => {
    requests.push([url.href, init.method, init.redirect]);
    return new Response(null, { status: 204 });
  } });
  assert.equal(await device.open("home.tail1234.ts.net", "Home", RELAY_PC), true);
  await device.complete(200);
  await device.complete(401, "https://office.tail1234.ts.net/api/bots");
  assert.deepEqual(requests, []);
  assert.deepEqual(device.external, []);
  assert.deepEqual(device.windows, ["https://home.tail1234.ts.net"]);
  await Promise.all([device.complete(401), device.complete(401)]);
  assert.deepEqual(device.external, [`https://${RELAY_PC}/pair?g=1`]);
  assert.deepEqual(device.pages, ["https://home.tail1234.ts.net/"]);
  assert.equal(device.closed(), true);
  assert.deepEqual(requests, [[`https://${RELAY_PC}/api/phone/google/start`, "HEAD", "error"]]);
});

test("shows the original paste page when the relay cannot take a Google sign-in", async () => {
  for (const status of [404, 409, 503, null]) {
    let probes = 0;
    const device = openDevice({ tailnet: "tail1234.ts.net", request: async () => {
      probes++;
      if (status === null) throw new TypeError("relay unreachable");
      return new Response(null, { status });
    } });
    assert.equal(await device.open("home.tail1234.ts.net", "Home", RELAY_PC), true);
    await device.complete(401);
    assert.deepEqual(device.external, []);
    assert.deepEqual(device.windows, ["https://home.tail1234.ts.net"]);
    assert.match(device.pages.at(-1), /^data:text\/html/);
    assert.equal(device.closed(), false);
    // The app hand-off check, then Google's for an answering relay; the 401 asks nothing more.
    assert.equal(probes, status === null ? 1 : 2);
    assert.deepEqual(device.logs, ["device window home.tail1234.ts.net: window"]);
  }
});

test("shows the paste page when the default browser cannot open", async () => {
  const device = openDevice({ tailnet: "tail1234.ts.net", request: async () => new Response(null, { status: 204 }), externalError: new Error("browser unavailable") });
  await device.open("home.tail1234.ts.net", "Home", RELAY_PC);
  await device.complete(401);
  assert.match(device.pages.at(-1), /^data:text\/html/);
  assert.equal(device.closed(), false);
});

test("never probes a relay candidate outside the baked base", async () => {
  let requested = false;
  const device = openDevice({ tailnet: "tail1234.ts.net", request: async () => { requested = true; } });
  assert.equal(await device.open("home.tail1234.ts.net", "Home", `${LABEL}.other.test`), true);
  await device.complete(401);
  assert.equal(requested, false);
  assert.deepEqual(device.external, []);
  assert.deepEqual(device.windows, ["https://home.tail1234.ts.net"]);
  assert.match(device.pages.at(-1), /^data:text\/html/);
});

test("reads the team base from a baked base or relay origin", () => {
  for (const baked of ["wink.test", "relay.wink.test", "https://relay.wink.test", "https://relay.wink.test/"]) {
    assert.equal(relayDeviceUrl(RELAY_PC, baked), `https://${RELAY_PC}/pair?g=1`, baked);
  }
  for (const baked of [undefined, "", "http://relay.wink.test", "relay.", "wink test", 42]) {
    assert.equal(relayDeviceUrl(RELAY_PC, baked), "", String(baked));
  }
});

test("refuses <label>.<other base>", async () => {
  await assertRefused([`${LABEL}.other.test`, `${LABEL}.test`, `${LABEL}.evilwink.test`, `${LABEL}.relay.wink.test`]);
});

test("refuses a 15-char label", async () => {
  await assertRefused([`${LABEL.slice(1)}.wink.test`, `${LABEL}a.wink.test`, `abcdefghijklmno1.wink.test`, `x.${RELAY_PC}`]);
});

test("refuses uppercase, port, path, userinfo and trailing-dot hosts", async () => {
  await assertRefused([RELAY_PC.toUpperCase(), `${LABEL}.WINK.test`, `${RELAY_PC}:444`, `${RELAY_PC}/x`, `a@${RELAY_PC}`, `${RELAY_PC}.evil.com`, `${RELAY_PC}.`]);
});

test("refuses a lookalike base where a dot is any other character", async () => {
  await assertRefused([`${LABEL}.winkxtest`, `${LABEL}.wink-test`, `${LABEL}xwink.test`]);
});

test("refuses a trailing newline or space", async () => {
  await assertRefused([`${RELAY_PC}\n`, `${RELAY_PC} `, ` ${RELAY_PC}`, `${RELAY_PC}\t`, 42, null]);
});

test("a PC with an answering tailnet host still opens the Wink window", async () => {
  const device = openDevice({ tailnet: "tail1234.ts.net" });
  assert.equal(await device.open("home.tail1234.ts.net", "Home"), true);
  assert.deepEqual(device.windows, ["https://home.tail1234.ts.net"]);
  assert.deepEqual(device.external, []);
});

test("no baked team relay opens no relay PC", async () => {
  for (const teamRelay of [null, ""]) {
    const device = openDevice({ teamRelay });
    assert.equal(await device.open(RELAY_PC, "Home"), false);
    assert.deepEqual(device.external, []);
  }
});

test("reads the tailnet from tailscale status", () => {
  const status = (Self) => JSON.stringify({ Self });
  assert.equal(tailnetFromStatus(status({ DNSName: "home.tail1234.ts.net." })), "tail1234.ts.net");
  assert.equal(tailnetFromStatus(status({ DNSName: "home.tail1234.ts.net" })), "tail1234.ts.net");
  for (const bad of [status(undefined), status({}), status({ DNSName: 42 }), status({ DNSName: "home.example.com." }), status({ DNSName: "home." }), "null", "{not json", "", undefined]) {
    assert.equal(tailnetFromStatus(bad), "");
  }
});

test("this PC's host from ORBIT_REMOTE_HOST is normalized like the tailscale status path", async () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const start = main.indexOf("async function localTailnet(");
  const end = main.indexOf("\n}", start) + 2;
  assert.ok(start >= 0 && end > start, "localTailnet slice bounds not found");
  const normalized = [];
  const context = {
    process: { env: { ORBIT_REMOTE_HOST: " Work.tail1234.ts.net " }, platform: "win32" },
    deviceTailnet,
    normalizedHost: (raw) => { normalized.push(raw); return normalizedHost(raw); },
    cachedTailnet: "",
    cachedSelfHost: "",
  };
  const localTailnet = vm.runInNewContext(`(${main.slice(start, end)})`, context);
  assert.equal(await localTailnet(), "tail1234.ts.net");
  assert.equal(context.cachedSelfHost, "work.tail1234.ts.net");
  assert.deepEqual(normalized, [" Work.tail1234.ts.net "]);
});

test("reads no tailnet while Tailscale is not running", () => {
  const status = (BackendState) => JSON.stringify({ BackendState, Self: { DNSName: "home.tail1234.ts.net." } });
  assert.equal(tailnetFromStatus(status("Running")), "tail1234.ts.net");
  for (const state of ["Stopped", "NeedsLogin", "Starting", "NoState"]) assert.equal(tailnetFromStatus(status(state)), "", state);
});

// Runs main's real tailnet lookup and the route openDeviceWindow picks, with `tailscale status` answering `answer()`.
function tailnetRoute(answer, env = {}, platform = "win32") {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const slice = (start, end) => main.slice(main.indexOf(start), main.indexOf(end, main.indexOf(start) + start.length));
  const calls = { status: 0 };
  const context = vm.createContext({
    deviceTailnet, tailnetFromStatus, selfHostFromStatus, normalizedHost, deviceWindowUrl, relayDeviceUrl, tailscaleCommands, URL,
    process: { platform, env },
    GOOGLE_CLIENT: { teamRelay: "wink.test" },
    execFile: (command, _args, _options, done) => {
      calls.status++;
      const [error, stdout] = answer(command);
      done(error, stdout);
    },
  });
  const lookup = vm.runInContext(`${slice("let cachedTailnet", "// The PC's login cookie")}\nlocalTailnet`, context);
  const route = vm.runInContext(`${slice("async function openDeviceWindow(", "  const url = ")}  return relayPc ? "relay" : "tailnet";\n}\nopenDeviceWindow`, context);
  return { calls, lookup, route, self: () => vm.runInContext("cachedSelfHost", context) };
}

test("a PC with both addresses takes its relay once Tailscale stops while Wink runs", async () => {
  const running = JSON.stringify({ BackendState: "Running", Self: { DNSName: "work.tail1234.ts.net." } });
  for (const stopped of [[new Error("Tailscale is not running"), ""], [null, JSON.stringify({ BackendState: "Stopped", Self: { DNSName: "work.tail1234.ts.net." } })]]) {
    let on = true;
    const pc = tailnetRoute(() => (on ? [null, running] : stopped));
    assert.equal(await pc.lookup(), "tail1234.ts.net");
    on = false;
    assert.equal(await pc.route("home.tail1234.ts.net", "Home", RELAY_PC), "relay");
    on = true;
    assert.equal(await pc.route("home.tail1234.ts.net", "Home", RELAY_PC), "tailnet");
  }
});

test("this PC's own row still brings its window to the front after Tailscale stops", async () => {
  let on = true;
  const running = JSON.stringify({ BackendState: "Running", Self: { DNSName: "work.tail1234.ts.net." } });
  const pc = tailnetRoute(() => (on ? [null, running] : [new Error("Tailscale is not running"), ""]));
  await pc.lookup();
  on = false;
  await pc.route("home.tail1234.ts.net", "Home", RELAY_PC);
  assert.equal(devicePickTarget("https://work.tail1234.ts.net/", "tail1234.ts.net", pc.self()), "self");
});

test("a tailnet-only PC keeps the tailnet found earlier", async () => {
  const pc = tailnetRoute(() => [null, JSON.stringify({ BackendState: "Running", Self: { DNSName: "work.tail1234.ts.net." } })]);
  assert.equal(await pc.route("home.tail1234.ts.net", "Home"), "tailnet");
  assert.equal(await pc.route("home.tail1234.ts.net", "Home"), "tailnet");
  assert.equal(pc.calls.status, 1);
});

test("a PC with both addresses checks Tailscale on every open with a configured host", async () => {
  let BackendState = "Running";
  const pc = tailnetRoute(() => [null, JSON.stringify({ BackendState })], { ORBIT_REMOTE_HOST: "Work.tail1234.ts.net" });
  assert.equal(await pc.lookup(), "tail1234.ts.net");
  assert.equal(await pc.route("home.tail1234.ts.net", "Home", RELAY_PC), "tailnet");
  BackendState = "Stopped";
  assert.equal(await pc.route("home.tail1234.ts.net", "Home", RELAY_PC), "relay");
  BackendState = "Running";
  assert.equal(await pc.route("home.tail1234.ts.net", "Home", RELAY_PC), "tailnet");
  assert.equal(pc.calls.status, 4);
});

test("a Mac with only the bundled Tailscale CLI uses the relay only after Tailscale stops", async () => {
  let BackendState = "Running";
  const pc = tailnetRoute((command) => (
    command === "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
      ? [null, JSON.stringify({ BackendState, Self: { DNSName: "work.tail1234.ts.net." } })]
      : [new Error("missing executable"), ""]
  ), { ORBIT_REMOTE_HOST: "work.tail1234.ts.net" }, "darwin");
  assert.equal(await pc.route("home.tail1234.ts.net", "Home", RELAY_PC), "tailnet");
  BackendState = "Stopped";
  assert.equal(await pc.route("home.tail1234.ts.net", "Home", RELAY_PC), "relay");
});

test("reads this PC's own host from tailscale status", () => {
  assert.equal(selfHostFromStatus(JSON.stringify({ Self: { DNSName: "Work.tail1234.ts.net." } })), "work.tail1234.ts.net");
  for (const bad of [JSON.stringify({ Self: { DNSName: "work.example.com." } }), "{not json", undefined]) assert.equal(selfHostFromStatus(bad), "");
});

// Runs main's real will-navigate handler for Home's window on Work.
function homeWindowOnWork({ relayPc = "", origin = "https://home.tail1234.ts.net/", tailnet = "tail1234.ts.net", ownRelay = "" } = {}) {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const start = main.indexOf('win.webContents.on("will-navigate"');
  const end = main.indexOf('win.webContents.on("will-redirect"', start);
  assert.ok(start >= 0 && end > start, "will-navigate slice bounds not found");
  const calls = { external: [], opened: [], focused: 0, paired: 0 };
  let navigate;
  const win = { webContents: { on: (_name, listener) => { navigate = listener; } } };
  vm.runInNewContext(main.slice(start, end), {
    win,
    url: new URL(origin),
    relayPc,
    URL,
    devicePairing: new Map([[win, () => void calls.paired++]]),
    tailnet,
    cachedSelfHost: "work.tail1234.ts.net",
    linkedFile: () => false,
    sameDesktopViewerOrigin,
    devicePickTarget,
    relayDeviceUrl,
    base: "wink.test",
    ownRelayLabel: () => ownRelay.split(".")[0],
    process: { env: { OMB_DATA_DIR: "data" } },
    safeExternalUrl: (target) => target,
    shell: { openExternal: async (target) => void calls.external.push(target) },
    activateMainWindow: () => void calls.focused++,
    openDeviceWindow: async (...args) => void calls.opened.push(args),
  });
  const go = (target) => {
    let prevented = false;
    navigate({ preventDefault: () => { prevented = true; } }, target);
    return prevented;
  };
  return { calls, go };
}

test("picking this PC in another PC's window focuses the main window, never the browser", () => {
  const { calls, go } = homeWindowOnWork();
  assert.equal(go("https://work.tail1234.ts.net/"), true);
  assert.equal(calls.focused, 1);
  assert.deepEqual(calls.external, []);
  assert.deepEqual(calls.opened, []);
});

test("picking a third PC in another PC's window opens its own window", () => {
  const { calls, go } = homeWindowOnWork();
  assert.equal(go("https://laptop.tail1234.ts.net/"), true);
  assert.deepEqual(calls.opened.map(([host]) => host), ["laptop.tail1234.ts.net"]);
  assert.deepEqual(calls.external, []);
  assert.equal(calls.focused, 0);
});

test("other links from a PC window still open in the browser", () => {
  const { calls, go } = homeWindowOnWork();
  assert.equal(go("https://home.tail1234.ts.net/threads"), false);
  const links = ["https://example.com/", "https://laptop.tail1234.ts.net/docs", "https://laptop.tail1234.ts.net/?key=1", "https://laptop.tail1234.ts.net:8443/", "http://laptop.tail1234.ts.net/", "https://evil.other.ts.net/", "https://:secret@laptop.tail1234.ts.net/", "https://user@laptop.tail1234.ts.net/"];
  for (const link of links) assert.equal(go(link), true);
  assert.deepEqual(calls.external, links);
  assert.deepEqual(calls.opened, []);
  assert.equal(calls.focused, 0);
});

test("a relay menu pick keeps the listed PC name through first sign-in", async () => {
  const { calls, go } = homeWindowOnWork();
  go(`https://${RELAY_PC}/`);
  await new Promise(setImmediate);
  const pc = handOffPc();
  const device = openDevice({ ...pc, roster: [{ host: "studio.tail1234.ts.net", relayHost: RELAY_PC, name: "Studio" }] });
  await device.open(...calls.opened[0]);
  await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/`);
  assert.equal(device.saved.length, 1);
  device.pageTitle();
  assert.equal(device.title(), "Wink - Studio");
  assert.match(decodeURIComponent(device.pages[0]), />Connecting to Studio<\/span><\/span><\/h2>/);
});

test("a tailnet menu pick uses the listed name on the link page", async () => {
  const { calls, go } = homeWindowOnWork({ origin: "https://laptop.tail1234.ts.net/" });
  const host = "home.tail1234.ts.net";
  go(`https://${host}/`);
  await new Promise(setImmediate);
  const device = openDevice({ tailnet: "tail1234.ts.net", roster: [{ host, name: "Studio" }] });
  await device.open(...calls.opened[0]);
  await device.complete(401);
  assert.equal(device.title(), "Wink - Studio");
  assert.match(decodeURIComponent(device.pages.at(-1)), />Wink - Studio<\/h2>/);
});

test("a relay window without a name keeps its code out of the title and connecting page", async () => {
  const device = openDevice({ ...handOffPc() });
  await device.open(RELAY_PC, LABEL);
  await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/`);
  assert.equal(device.title(), "Wink");
  assert.doesNotMatch(decodeURIComponent(device.pages[0]), new RegExp(LABEL));
});

for (const fallback of [LABEL, RELAY_PC, "Wink"]) {
  test(`a known PC name survives a relay sign-in that answers with ${fallback}`, async () => {
    const device = openDevice({ ...handOffPc(), remote: [{ name: fallback, current: true }] });
    await device.open(RELAY_PC, "Studio");
    await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/`);
    device.pageTitle();
    assert.equal(device.title(), "Wink - Studio");
  });

  test(`a relay roster answering with ${fallback} keeps the address out of the connecting page`, async () => {
    const device = openDevice({ ...handOffPc(), roster: [{ host: RELAY_PC, name: fallback }] });
    await device.open(RELAY_PC, LABEL);
    await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/`);
    assert.doesNotMatch(decodeURIComponent(device.pages[0]), new RegExp(LABEL));
    assert.equal(device.title(), "Wink");
  });
}

test("a PC missing from the list supplies its own name after sign-in", async () => {
  const device = openDevice({ ...handOffPc(), remote: [{ name: "Other", current: false }, { name: "Studio", current: true }] });
  await device.open(RELAY_PC, LABEL);
  await settle(() => device.pages.at(-1) === `https://${RELAY_PC}/`);
  device.pageTitle();
  assert.equal(device.title(), "Wink - Studio");
});

test("a PC known only to the source picker still has a name before sign-in", async () => {
  const host = "abcdefghijklmnox.wink.test";
  const { calls, go } = homeWindowOnWork({ relayPc: RELAY_PC, origin: `https://${RELAY_PC}/`, tailnet: "" });
  go(`https://${host}/`);
  await new Promise(setImmediate);
  const device = openDevice({ ...handOffPc(), remote: [{ host, name: "Studio" }] });
  await device.open(...calls.opened[0]);
  await settle(() => device.pages.at(-1) === `https://${host}/`);
  assert.match(decodeURIComponent(device.pages[0]), />Connecting to Studio<\/span><\/span><\/h2>/);
  assert.equal(device.title(), "Wink - Studio");
});

test("picking an open PC with its newly known name updates its title and link page", async () => {
  const host = "home.tail1234.ts.net";
  const device = openDevice({ tailnet: "tail1234.ts.net" });
  await device.open(host, "home");
  assert.equal(device.title(), "Wink - home");
  await device.complete(401);
  await device.open(host, "Studio");
  device.pageTitle();
  assert.equal(device.windows.length, 1);
  assert.equal(device.title(), "Wink - Studio");
  assert.match(decodeURIComponent(device.pages.at(-1)), />Wink - Studio<\/h2>/);
});

test("titles the window with the PC name", () => {
  assert.equal(deviceWindowTitle("Home", "home.ts.net"), "Wink - Home");
  assert.equal(deviceWindowTitle("  ", "home.ts.net"), "Wink - home.ts.net");
});

test("focuses an open PC window instead of opening a second", () => {
  const windows = new Map();
  let created = 0;
  const create = () => {
    created += 1;
    return new FakeWindow();
  };
  const first = openOrFocus(windows, "https://home.ts.net", create);
  first.minimized = true;
  assert.equal(openOrFocus(windows, "https://home.ts.net", create), first);
  assert.equal(created, 1);
  assert.equal(first.focused, 1);
  assert.equal(first.minimized, false);
  openOrFocus(windows, "https://work.ts.net", create);
  assert.equal(created, 2);
});

test("reopens after the PC window closes", () => {
  const windows = new Map();
  const first = openOrFocus(windows, "https://home.ts.net", () => new FakeWindow());
  first.close();
  assert.equal(windows.size, 0);
  const second = openOrFocus(windows, "https://home.ts.net", () => new FakeWindow());
  assert.notEqual(second, first);
});

test("link page only navigates to the PC's own handshake", () => {
  const page = decodeURIComponent(
    deviceLinkPage({ host: "home.ts.net", title: "t", heading: "<b>", help: "h", placeholder: "p", submit: "s", invalid: "i", look: LOOK }),
  );
  assert.ok(page.startsWith("data:text/html"));
  assert.ok(page.includes('const host="home.ts.net"'));
  assert.ok(page.includes('"https://"+host+"/remote?key="+key'));
  assert.ok(page.includes("&lt;b&gt;"));
  const [, script] = page.match(/<script>([\s\S]*)<\/script>/);
  for (const hash of ["", "#refused"]) {
    const alert = { hidden: true };
    vm.runInNewContext(script, { location: { hash }, URL, document: { querySelector: (selector) => selector === "form" ? { addEventListener() {} } : alert } });
    assert.equal(alert.hidden, hash === "");
  }
});

test("unreachable help is escaped and preserves the retry destination", () => {
  const page = decodeURIComponent(deviceUnreachablePage({ host: "home.tail1234.ts.net", title: "Wink", heading: "Can't reach Home", help: "<Check Tailscale>", retry: "Retry", look: LOOK }));
  assert.ok(page.includes("&lt;Check Tailscale&gt;"));
  assert.ok(page.includes('location.assign("https://"+'));
  assert.equal(page.includes("<Check Tailscale>"), false);
});

function assertTabStatus(html) {
  const { handOffPage } = require("./tab-page.cjs");
  const tab = handOffPage({ heading: "Wink is open." });
  const [tile] = tab.match(/<main[^>]*><svg.*?<\/svg>/);
  assert.ok(html.includes(tile), "the tab's centered Wink tile");
  assert.match(html, /<\/svg><h2 style="[^"]*display:flex;align-items:center;justify-content:center;gap:8px/);
}

test("connecting shows the tab's tile and status row with a motion-aware spinner", () => {
  const html = decodeURIComponent(deviceConnectingPage({ title: "Wink", heading: "Connecting to Studio", look: LOOK }));
  assertTabStatus(html);
  assert.match(html, /<h2[^>]*><span style="white-space:nowrap"><span class="spinner" aria-hidden="true"><\/span><span style="white-space:normal">Connecting to Studio<\/span><\/span><\/h2>/);
  assert.match(html, /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\.spinner\{animation:spin /);
  assert.doesNotMatch(html, /<p\b|<button|<script|#16a34a/);
});

test("the spinner stays beside the first line when the PC name wraps", async () => {
  const connecting = (lang, name) => deviceConnectingPage({ title: "Wink", heading: translate(lang, "packaged.deviceConnecting", { name }), look: LOOK });
  const english = connecting("en", "Studio-Workstation-Video-Editing-02");
  if (process.env.PLAYWRIGHT) {
    const { chromium } = require(process.env.PLAYWRIGHT);
    const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    try {
      const page = await browser.newPage({ offline: true, reducedMotion: "reduce" });
      for (const [width, url] of [[360, english], [1280, english], [360, connecting("ko", "작업실가".repeat(16))]]) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(url);
        const { wrapped, gap, offset } = await page.locator(".spinner").evaluate((spinner) => {
          const box = spinner.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(spinner.nextSibling);
          const rects = range.getClientRects();
          const first = rects[0];
          return { wrapped: rects[rects.length - 1].top >= first.bottom, gap: first.left - box.right, offset: (box.top + box.bottom - first.top - first.bottom) / 2 };
        });
        assert.ok(wrapped, `expected a wrapped heading at ${width}px`);
        assert.ok(Math.abs(gap - 8) < 1 && Math.abs(offset) < 3, `${width}px: gap ${gap}px, vertical offset ${offset}px`);
      }
    } finally {
      await browser.close();
    }
  }
  assert.match(decodeURIComponent(english), /\.spinner\{display:inline-block;[^}]*margin-inline-end:8px/);
});

test("unreachable shows the tab's tile and failure row above the help and Retry", () => {
  const html = decodeURIComponent(deviceUnreachablePage({ host: "home.ts.net", title: "Wink", heading: "Can't reach Studio", help: "Check the PC", retry: "Retry", look: LOOK }));
  assertTabStatus(html);
  assert.match(html, /<h2[^>]*>Can't reach Studio<\/h2><p style="[^"]*line-height:1.5;word-break:keep-all[^"]*">Check the PC<\/p>\s*<button[^>]*>Retry<\/button>/);
  assert.doesNotMatch(html, /spinner|#16a34a/);
});

test("connecting and unreachable use the sign-in tab's heading and help fonts", () => {
  const look = nativePageLook("precision-arcade", "Geist, sans-serif");
  const data = { title: "Wink", heading: "Connecting to Studio", look };
  const connecting = decodeURIComponent(deviceConnectingPage(data));
  const unreachable = decodeURIComponent(deviceUnreachablePage({ ...data, host: "home.ts.net", help: "Check the PC", retry: "Retry" }));
  for (const html of [connecting, unreachable]) {
    assert.match(html, /<h2 style="[^"]*font:bold 18px system-ui,sans-serif[;"]/);
  }
  assert.match(unreachable, /<p style="[^"]*font:14px system-ui,sans-serif[;"]/);
  assert.match(unreachable, /<button style="[^"]*font:inherit;font-weight:600;/);
});

test("PC pages wear the app's skin: its face, ground and ink", () => {
  const look = nativePageLook("github-dimmed", "Geist, Inter, -apple-system, 'Segoe UI', 'Malgun Gothic', sans-serif");
  const pages = {
    connecting: deviceConnectingPage({ title: "Wink - 5090", heading: "Connecting to 5090", look }),
    unreachable: deviceUnreachablePage({ host: "home.tail1234.ts.net", title: "Wink", heading: "Can't reach 5090", help: "Check Tailscale", retry: "Retry", look }),
    link: deviceLinkPage({ host: "home.tail1234.ts.net", title: "Wink", heading: "Wink - 5090", help: "h", placeholder: "p", submit: "s", invalid: "i", look }),
  };
  for (const [name, href] of Object.entries(pages)) {
    assert.ok(href.length < 4096, `${name} keeps the font out of the document URL`);
    const html = decodeURIComponent(href);
    assert.ok(html.includes("body{font-family:Geist, Inter, -apple-system, 'Segoe UI', 'Malgun Gothic', sans-serif}"), name);
    assert.match(html, /url\(wink-font:\/\/bundle\/Geist-Variable\.woff2\)/, name);
    assert.match(html, /h2\{font-size:20px;font-weight:600;letter-spacing:-0.02em;/, name);
    assert.ok(html.includes("background:#22272e") && html.includes("color:#adbac7"), name);
    assert.doesNotMatch(html, /#070707|#f5f5f5|#a1a1aa|#18181b|#3f3f46/, name);
    if (name === "link") assert.doesNotMatch(html, /system-ui|font-size:18px/, name);
  }
});

test("PC headings can wrap long unbroken names on all three pages", () => {
  const look = nativePageLook("github-dimmed", "sans-serif", "");
  const data = { title: "Wink", heading: "W".repeat(64), host: "home.ts.net", look };
  for (const page of [deviceConnectingPage, deviceUnreachablePage, deviceLinkPage]) {
    assert.match(decodeURIComponent(page(data)), /h2\{[^}]*overflow-wrap:anywhere/, page.name);
  }
  assert.match(decodeURIComponent(deviceLinkPage({ ...data, help: data.heading })), /<p style="[^"]*overflow-wrap:anywhere"/);
});

test("main process sandboxes PC windows without the app preload", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const open = openDeviceWindowSource(main);
  assert.ok(DEVICE_WINDOW_PARTITION.startsWith("persist:"));
  assert.ok(open.includes("partition: DEVICE_WINDOW_PARTITION"));
  assert.ok(open.includes("sandbox: true"));
  assert.ok(open.includes("nodeIntegration: false"));
  assert.ok(open.includes("contextIsolation: true"));
  assert.equal(open.includes("preload"), false);
  assert.ok(open.includes("pointDevicePreferences(url.href)"));
  assert.ok(open.includes("watchPointDevice(win, url.href)"));
  assert.equal(open.includes("appAuthorization"), false);
  assert.ok(open.includes("watchDeviceLoad(win.webContents"));
  assert.ok(open.includes("host: url.hostname"));
  assert.ok(open.includes("reloadIfStuck()"));
});

test("main process sends a main-frame 403 to its window's watcher", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const open = openDeviceWindowSource(main);
  assert.ok(open.includes('statusCode === 403 && resourceType === "mainFrame"'));
  assert.ok(open.includes("deviceLoads.get(target)?.refused(href)"));
});

const ORIGIN = "https://home.tail1234.ts.net";
const linked = (filePath, origin = ORIGIN, thread = "t-1") => `${origin}/api/threads/${thread}/linked-file?path=${encodeURIComponent(filePath)}`;

test("linked-file URLs on the PC's own origin get a download name", () => {
  assert.equal(deviceLinkedFileName(linked("/Users/me/Report.pdf"), ORIGIN), "Report.pdf");
  assert.equal(deviceLinkedFileName(linked("C:\\Users\\me\\notes.final.docx"), ORIGIN), "notes.final.docx");
});

test("other paths, origins and lookalike hosts are not linked files", () => {
  assert.equal(deviceLinkedFileName(`${ORIGIN}/api/threads/t-1/linked-file`, ORIGIN), "");
  assert.equal(deviceLinkedFileName(`${ORIGIN}/api/threads/t-1/other?path=%2Fa.pdf`, ORIGIN), "");
  assert.equal(deviceLinkedFileName(`${ORIGIN}/api/threads/a/b/linked-file?path=%2Fa.pdf`, ORIGIN), "");
  assert.equal(deviceLinkedFileName(`${ORIGIN}/x/api/threads/t-1/linked-file?path=%2Fa.pdf`, ORIGIN), "");
  assert.equal(deviceLinkedFileName(linked("/a.pdf", "https://other.tail1234.ts.net"), ORIGIN), "");
  assert.equal(deviceLinkedFileName(linked("/a.pdf", "https://home.tail1234.ts.net.evil.com"), ORIGIN), "");
  assert.equal(deviceLinkedFileName(linked("/a.pdf", "https://home.tail1234.ts.net:8443"), ORIGIN), "");
  assert.equal(deviceLinkedFileName(linked("/a.pdf", "http://home.tail1234.ts.net"), ORIGIN), "");
  assert.equal(deviceLinkedFileName(linked("/a.pdf").replace("https://", "https://user@"), ORIGIN), "");
  assert.equal(deviceLinkedFileName("not a url", ORIGIN), "");
  assert.equal(deviceLinkedFileName(undefined, ORIGIN), "");
});

test("download names are safe and keep the extension", () => {
  const name = (filePath) => deviceLinkedFileName(linked(filePath), ORIGIN);
  assert.equal(name("/a/../../etc/passwd.pdf"), "passwd.pdf");
  assert.equal(name(".."), "file");
  assert.equal(name("/tmp/.."), "file");
  assert.equal(name("/tmp/"), "file");
  assert.equal(name("/tmp/../.pdf"), "file.pdf");
  assert.equal(name("/x/a:b*c?.pdf"), "a_b_c_.pdf");
  assert.equal(name("/x/CON.pdf"), "_CON.pdf");
  assert.equal(name("/x/com1.txt"), "_com1.txt");
  assert.equal(name("/x/nul"), "_nul");
  assert.equal(name("/x/report.pdf. . "), "report.pdf");
  assert.equal(name("/x/run.exe"), "run.exe");
  const long = name(`/x/${"a".repeat(400)}.pdf`);
  assert.ok(long.length <= 120);
  assert.ok(long.endsWith(".pdf"));
  for (const safe of [name("/x/a\u0000b.pdf"), name("C:\\x\\..\\y.pdf")]) {
    // oxlint-disable-next-line no-control-regex -- the name must come out without them
    assert.equal(/[\\/:*?"<>|\u0000-\u001f]/.test(safe), false);
    assert.ok(safe.endsWith(".pdf"));
  }
});

const tempFolder = (t) => {
  const folder = mkdtempSync(join(tmpdir(), "wink-device-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

test("linked files stream to disk without buffering the whole body", async (t) => {
  const filePath = join(tempFolder(t), "clip.mp4");
  const response = new Response(ReadableStream.from([Buffer.from("first "), Buffer.from("second")]));
  response.arrayBuffer = () => Promise.reject(new Error("buffered the whole body"));
  await saveDeviceLinkedFile(response, filePath);
  assert.equal(readFileSync(filePath, "utf8"), "first second");
});

test("a failed or aborted linked file download leaves no partial file", async (t) => {
  for (const error of [new Error("connection reset"), new DOMException("This operation was aborted", "AbortError")]) {
    const folder = tempFolder(t);
    const body = ReadableStream.from(
      (async function* () {
        yield Buffer.from("partial");
        throw error;
      })(),
    );
    await assert.rejects(saveDeviceLinkedFile(new Response(body), join(folder, "clip.mp4")), error);
    assert.deepEqual(readdirSync(folder), []);
  }
});

test("main process downloads PC linked files instead of opening the browser", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const open = openDeviceWindowSource(main);
  assert.ok(open.includes("handleDeviceLinkedFile(target, url.origin"));
  assert.ok(main.includes("await saveDeviceLinkedFile(response, filePath)"));
  assert.ok(main.includes('nativeText("packaged.deviceFileFailed")'));
});

test("links in a relay PC's window open outside it, and its Google button signs in through the browser", () => {
  // A relay window opens only when this PC has no tailnet.
  const { calls, go } = homeWindowOnWork({ relayPc: RELAY_PC, origin: `https://${RELAY_PC}/`, tailnet: "" });
  assert.equal(go(`https://${RELAY_PC}/threads`), false);
  assert.equal(go(`https://${RELAY_PC}/api/phone/google/start`), true);
  assert.equal(calls.paired, 1);
  const links = ["https://example.com/", "https://home.tail1234.ts.net/", `https://${LABEL.replace("a", "b")}.wink.test/threads`, `https://${LABEL.replace("a", "b")}.other.test/`];
  for (const link of links) assert.equal(go(link), true);
  assert.deepEqual(calls.external, links);
  assert.deepEqual(calls.opened, []);
  assert.equal(calls.focused, 0);
});

test("picking PCs in a relay PC's window follows the PC menu rules, never the browser", async () => {
  const work = `${LABEL.replace("a", "w")}.wink.test`;
  const laptop = `${LABEL.replace("a", "l")}.wink.test`;
  const { calls, go } = homeWindowOnWork({ relayPc: RELAY_PC, origin: `https://${RELAY_PC}/`, tailnet: "", ownRelay: work });
  assert.equal(go(`https://${work}/`), true);
  assert.equal(calls.focused, 1, "this PC is known without asking its server");
  assert.equal(go(`https://${laptop}/`), true);
  await new Promise(setImmediate);
  assert.equal(calls.focused, 1);
  assert.deepEqual(calls.opened.map(([host]) => host), [laptop]);
  assert.deepEqual(calls.external, []);
});

test("this PC's relay label from its own key is the one the relay gave it", () => {
  const dir = mkdtempSync(join(tmpdir(), "wink-label-"));
  try {
    assert.equal(ownRelayLabel(dir), "", "a PC never on a relay has none");
    const { label } = loadOrCreateIdentity(dir);
    assert.equal(ownRelayLabel(dir), label);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A loopback that hands over `code` at once, or never. */
const fakeLoopback = (code) => async () => ({ port: 5, code: code ? Promise.resolve(code) : new Promise(() => {}), answer: async () => {}, close: () => {} });

test("relayHandOff gives up when the window closes or the sign-in never finishes", async () => {
  const stop = new AbortController();
  const closedEarly = relayHandOff(`https://${RELAY_PC}`, {
    request: async () => assert.fail("no claim"), openExternal: async () => {}, setCookie: async () => assert.fail("no cookie"),
    signal: stop.signal, listen: fakeLoopback(null), wait: () => new Promise(() => {}),
  });
  stop.abort();
  assert.equal(await closedEarly, "closed");
  const closing = new AbortController();
  const closedMidClaim = await relayHandOff(`https://${RELAY_PC}`, {
    request: async () => (closing.abort(), Response.json({ ok: true, token: PHONE_TOKEN })), openExternal: async () => {}, setCookie: async () => assert.fail("no cookie"),
    signal: closing.signal, listen: fakeLoopback("c".repeat(43)), wait: () => new Promise(() => {}),
  });
  assert.equal(closedMidClaim, "closed");
  const waits = [];
  const timedOut = await relayHandOff(`https://${RELAY_PC}`, {
    request: async () => assert.fail("no claim"), openExternal: async () => {}, setCookie: async () => assert.fail("no cookie"),
    listen: fakeLoopback(null), wait: async (ms) => void waits.push(ms),
  });
  assert.equal(timedOut, "timeout");
  assert.deepEqual(waits, [5 * 60_000]);
  for (const token of ["wkd_short", "not-a-token", 42, null]) {
    const refused = await relayHandOff(`https://${RELAY_PC}`, {
      request: async () => Response.json({ ok: true, token }), openExternal: async () => {}, setCookie: async () => assert.fail("no cookie"),
      listen: fakeLoopback("c".repeat(43)), wait: () => new Promise(() => {}),
    });
    assert.equal(refused, "refused", String(token));
  }
});

test("relayHandOff asks again with a fresh nonce when a claim's reply is lost, until the PC's hold ends", async () => {
  for (const lost of [() => { throw new TypeError("reply lost"); }, () => new Response(null, { status: 503 }), () => new Response(null, { status: 429 })]) {
    const bodies = [], cookies = [];
    const result = await relayHandOff(`https://${RELAY_PC}`, {
      request: async (_url, init) => (bodies.push(JSON.parse(init.body)), bodies.length === 1 ? lost() : Response.json({ ok: true, token: PHONE_TOKEN })),
      openExternal: async () => {}, setCookie: async (cookie) => void cookies.push(cookie.value),
      listen: fakeLoopback("c".repeat(43)), wait: async () => {},
    });
    assert.equal(result, "signed-in");
    assert.deepEqual(cookies, [PHONE_TOKEN]);
    assert.equal(bodies.length, 2);
    assert.notEqual(bodies[0].nonce, bodies[1].nonce);
  }
  let clock = 0;
  const gaveUp = await relayHandOff(`https://${RELAY_PC}`, {
    request: async () => { throw new TypeError("offline"); }, openExternal: async () => {}, setCookie: async () => assert.fail("no cookie"),
    listen: fakeLoopback("c".repeat(43)), wait: (ms) => (ms > 60_000 ? new Promise(() => {}) : Promise.resolve(void (clock += ms))), now: () => clock,
  });
  assert.equal(gaveUp, "timeout");
  assert.ok(clock >= 2 * 60_000 && clock < 2 * 60_000 + 2000);
});

test("the loopback takes one well-formed code from this PC and answers the tab once the claim settles", async () => {
  const pc = handOffPc();
  let link;
  const result = relayHandOff(`https://${RELAY_PC}`, {
    request: pc.request, openExternal: async (href) => { link = new URL(href); }, setCookie: async () => {}, wait: () => new Promise(() => {}),
    tab: { lang: "en", open: "Wink is open.", close: "You can close this tab.", failed: "Go back to Wink and try again." },
  });
  await settle(() => link);
  const port = link.searchParams.get("port");
  const code = "k".repeat(43);
  // A page elsewhere that renames this address (DNS rebinding) sends its own Host.
  const get = (path, host, method = "GET") => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, method, headers: host ? { host } : {} }, (res) => resolve(res.resume().statusCode)).on("error", reject).end();
  });
  assert.equal(await get(`/?code=${"k".repeat(42)}`), 404);
  assert.equal(await get(`/other?code=${code}`), 404);
  assert.equal(await get(`/?code=${code}`, `evil.example:${port}`), 404);
  assert.equal(await get(`/?code=${code}`, null, "POST"), 404);
  const back = await fetch(`http://127.0.0.1:${port}/?code=${code}`);
  assert.equal(back.status, 200);
  assert.equal(back.headers.get("cache-control"), "no-store");
  assert.equal(back.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'");
  // That code claims nothing, so the tab gets one line and no check mark.
  const failed = await back.text();
  assert.match(failed, /<main[^>]*><svg[^>]*aria-label="Wink".*?<\/svg><h1[^>]*>Go back to Wink and try again\.<\/h1><\/main>/);
  assert.doesNotMatch(failed, /aria-hidden|<h2|Wink is open|<script/);
  // An unknown code claims nothing, and the listener is gone once the sign-in ends.
  assert.equal(await result, "refused");
  await assert.rejects(fetch(`http://127.0.0.1:${port}/?code=${code}`));
});

test("the open-PC tab keeps its words and layout with one main heading", () => {
  const { handOffPage } = require("./tab-page.cjs");
  const logo = '<svg width="64" height="64" viewBox="0 0 256 256" role="img" aria-label="Wink" style="display:block;margin:0 auto 20px"><defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1f2747"/><stop offset="1" stop-color="#0a0e19"/></linearGradient></defs><rect x="12" y="12" width="232" height="232" rx="54" fill="url(#tile)" stroke="#323b5c" stroke-width="3"/><path d="M72 86 L122 128 L72 170" fill="none" stroke="#ff4d9d" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/><rect x="146" y="156" width="52" height="28" rx="14" fill="#ffd447"/></svg>';
  const check = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style="flex:none"><circle cx="12" cy="12" r="11" fill="#16a34a"/><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const start = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Wink</title>
<body style="margin:0;display:grid;place-items:center;height:100vh;background:#070707;color:#f5f5f5;font:14px system-ui,sans-serif">
<main style="max-width:440px;padding:32px;text-align:center">${logo}`;
  const end = `</main>
</body></html>`;
  const open = `${start}<h1 style="margin:0 0 10px;font-size:18px;display:flex;align-items:center;justify-content:center;gap:8px">${check}Wink is open.</h1><p style="margin:0;color:#a1a1aa;line-height:1.5;word-break:keep-all">You can close this tab.</p>${end}`;
  function openTab(lang) {
    const heading = translate(lang, "packaged.deviceTabOpen");
    const help = translate(lang, "packaged.deviceTabClose");
    return handOffPage({ lang, heading, help });
  }
  assert.equal(openTab("en"), open);
  assert.equal(openTab("ko"), open.replace('lang="en"', 'lang="ko"').replace("Wink is open.", "Wink가 열렸어요.").replace("You can close this tab.", "이 탭은 닫아도 돼요."));
  assert.equal(handOffPage({ lang: "en", help: "Go back to Wink and try again." }),
    `${start}<h1 style="font:inherit;margin:0;color:#a1a1aa;line-height:1.5;word-break:keep-all">Go back to Wink and try again.</h1>${end}`);
  assert.equal(handOffPage({ lang: "en", heading: "<Wink & friends>", help: `"you're" fine` }),
    open.replace("Wink is open.", "&#60;Wink &#38; friends&#62;").replace("You can close this tab.", "&#34;you&#39;re&#34; fine"));
});
