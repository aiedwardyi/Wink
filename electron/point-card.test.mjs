import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

const windows = vi.hoisted(() => []);
const pages = vi.hoisted(() => ({}));
const work = vi.hoisted(() => ({ area: {} }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Electron only exists inside its own process.
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class BrowserWindow extends EventEmitter {
    constructor({ width, height, type }) {
      super();
      this.type = type;
      this.size = [width, height];
      this.webContents = Object.assign(new EventEmitter(), {
        ipc: new EventEmitter(),
        mainFrame: {}, send() {}, setWindowOpenHandler() {}, isCrashed: () => false,
      });
      windows.push(this);
    }
    removeMenu() {}
    setContentProtection(value) { this.protected = value; }
    async loadURL(url) { this.webContents.mainFrame.url = url; }
    setBounds(bounds) { this.bounds = bounds; this.size = this.min = this.max = [bounds.width, bounds.height]; }
    getBounds() { return this.bounds; }
    setMinimumSize(...size) { this.min = size; }
    setMaximumSize(...size) { this.max = size; }
    getContentSize() { return this.size; }
    // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- Native window API.
    setShape([cut]) { this.cut = cut; }
    show() {
      // FancyZones restores the app's last zone for ordinary windows, keeping a fixed window's size.
      if (work.zone && this.type !== "toolbar") {
        this.bounds = { ...this.bounds, ...work.zone };
        this.emit("move");
      }
    }
    getNativeWindowHandle() { return Buffer.alloc(8); }
    focus() {}
    isVisible() { return Boolean(this.cut) && !this.hidden; }
    isDestroyed() { return Boolean(this.ended); }
    destroy() {
      this.ended = (this.ended ?? 0) + 1;
      this.emit("closed");
    }
  }
  return {
    BrowserWindow, app: {}, nativeImage: {}, shell: {},
    screen: {
      screenToDipPoint: ({ x, y }) => ({ x: x / work.scale, y: y / work.scale }),
      getDisplayMatching: () => ({ workArea: work.area }),
    },
    session: { fromPartition: () => ({
      setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} },
      protocol: {
        isProtocolHandled: scheme => scheme in pages,
        handle(scheme, answer) {
          if (scheme in pages) throw new Error("Handled twice");
          pages[scheme] = answer;
        },
      },
    }) },
  };
});
import { app } from "electron";
import { installPointAsk } from "./point-ask.mjs";
import { createPointCard } from "./point-card.mjs";
import { watchPointDevice } from "./point-device.mjs";

function open({ x = 600, y, screen = 1392, marked, rect = { x: x - 60, y: y - 16, width: 190, height: 34 }, on }) {
  const card = createPointCard({ page: { getURL: () => "http://127.0.0.1:4820/" }, labels: { face: "" }, close() {}, front() {}, ...on });
  const win = windows.at(-1);
  const view = win.webContents;
  const send = (channel, value) => view.ipc.emit(channel, { senderFrame: view.mainFrame }, value);
  send("point:ready");
  work.scale = 1;
  work.area = { x: 0, y: 0, width: 2560, height: screen };
  card.spot({ spot: { x, y }, rect, area: work.area, scale: 1, marked });
  return { card, win, send };
}

it.each([
  ["below", { y: 300 }, { x: 0, y: 0 }],
  ["above", { y: 1300 }, { x: 0, y: 749 }],
  ["above at the right edge", { x: 2520, y: 1300 }, { x: 152, y: 749 }],
  ["above in a low window", { y: 420, screen: 500 }, { x: 0, y: 214 }],
])("cuts the window around the box %s, wherever the page saw it", (_place, spot, corner) => {
  const { win, send } = open(spot);
  send("point:size", { x: 20, y: 358, width: 320, height: 50 });
  // Remote desktop and screen sharing show the open box.
  expect(win.protected).toBeUndefined();
  expect(win.cut).toEqual({ ...corner, width: 360, height: 86 });
});

it("takes the size and the cut of a monitor with another scale", () => {
  const { win, send } = open({ x: 2520, y: 1300 });
  expect([win.min, win.max]).toEqual([[0, 0], [0, 0]]);
  win.emit("move");
  expect(win.cut).toBeUndefined();
  send("point:size", { width: 320, height: 50 });
  win.size = [513, 836];
  win.emit("move");
  expect(win.cut).toEqual({ x: 153, y: 750, width: 360, height: 86 });
});

// Where the box is drawn on the screen: inside the cut, less the page's padding around it.
const drawn = win => ({ top: win.bounds.y + win.cut.y + 12, bottom: win.bounds.y + win.cut.y + win.cut.height - 24 });

const home = { x: 0, width: 5120, height: 1440, bottom: 1380, scale: 1.25, zone: { x: 2850, y: 0 } };
const primary = { x: 0, width: 2560, height: 1440, bottom: 1392, scale: 1 };
const secondary = { ...primary, x: 2560 };

function questions(display, left, remote = false) {
  const { x, width, height, bottom, scale, zone } = display;
  work.scale = scale;
  work.area = { x: x / scale, y: 0, width: width / scale, height: bottom / scale };
  work.zone = zone;
  onTestFinished(() => { work.zone = undefined; });
  const ipc = new EventEmitter();
  const labels = { botId: "one", threadId: "chat", name: "Sky", title: "Sky", untitled: "Screen",
    placeholder: "Message Sky", color: "blue", accent: "#2266aa", face: "" };
  const windowAt = url => Object.assign(new EventEmitter(), {
    getBounds: () => ({ x: left / scale, y: 0, width: 1600 / scale, height: bottom / scale }),
    webContents: Object.assign(new EventEmitter(), {
      getURL: () => url, mainFrame: { url }, ipc: new EventEmitter(), isDestroyed: () => false,
      getBackgroundThrottling: () => false,
    }),
  });
  const local = windowAt("http://127.0.0.1:4820/");
  let helper;
  installPointAsk(local, ipc, null, () => true, createPointCard, () => {
    helper = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    return helper;
  }, "win32");
  onTestFinished(() => local.emit("closed"));
  ipc.emit("point:target", {}, labels);
  if (remote) {
    const device = windowAt("https://desk.example/");
    const page = device.webContents;
    watchPointDevice(device, page.getURL());
    page.emit("did-navigate", {}, page.getURL(), 200);
    device.emit("focus");
    page.ipc.emit("point-device:target", { senderFrame: page.mainFrame }, { ...labels, botId: "two" });
    onTestFinished(() => device.emit("closed"));
  }
  return (spot, rect) => {
    const area = { x, y: 0, width, height: rect ? bottom : height };
    const rows = [{ type: "down" }, { type: "click" }, { type: "spot", spot, rect, marked: !!rect, scale, area }];
    helper.stdout.emit("data", Buffer.from(rows.map(row => JSON.stringify(row) + "\n").join("")));
    const win = windows.at(-1);
    const view = win.webContents;
    const send = (channel, value) => view.ipc.emit(channel, { senderFrame: view.mainFrame }, value);
    view.send = (channel, value) => {
      if (channel === "point:init") expect(value.botId).toBe(remote ? "two" : "one");
    };
    send("point:ready");
    send("point:size", { width: 320, height: 50 });
    return { win, send };
  };
}

it.each([
  ["on the desktop left of the app", 2362, 2058, 1155, 708, 535, false],
  ["inside the app", 3500, 4012, 1272, 155, 99, false],
  ["inside another PC's window", 3500, 4012, 1272, 155, 99, true],
  ["after moving the app left", 0, 1012, 1222, 155, 99, false],
])("opens beside the release %s even when new windows snap to a saved zone", (_where, left, x, y, width, height, remote) => {
  const release = questions(home, left, remote);
  const { win } = release({ x, y }, { x: x - width, y: y - height, width, height });
  expect.soft(win.bounds.x + win.cut.x + 20).toBeCloseTo(x / home.scale + 20);
  expect.soft(drawn(win).bottom).toBeCloseTo(y / home.scale - 12);
  const click = release({ x, y }).win;
  expect(click.bounds.x + click.cut.x + 20).toBeCloseTo(x / home.scale);
  expect(drawn(click).bottom).toBeCloseTo(y / home.scale);
});

it.each([home, primary, secondary])("keeps the next click at the pointer after moving a box on $width at $x", display => {
  const { x, width, bottom, scale } = display;
  const spot = { x: x + 900, y: 500 };
  const release = questions(display, x);
  const { win } = release(spot, { x: x + 700, y: 400, width: 200, height: 100 });
  expect.soft(win.bounds.x + win.cut.x + 340).toBe(spot.x / scale);
  expect.soft(drawn(win).top).toBe(spot.y / scale + 12);
  win.bounds = { ...win.bounds, x: x / scale + 80, y: 50 };
  win.emit("moved");
  expect(win.bounds.x).toBe(x / scale + 80);
  const click = { x: x + width - 10, y: bottom - 10 };
  const next = release(click).win;
  expect(next.bounds.x + next.cut.x + 340).toBe(click.x / scale);
  expect(drawn(next).bottom).toBe(click.y / scale);
});

it("keeps a multiline draft anchored while the box changes size", () => {
  const { win, send } = open({ y: 1300 });
  send("point:size", { width: 320, height: 50 });
  expect(drawn(win)).toEqual({ top: 1250, bottom: 1300 });
  send("point:size", { width: 320, height: 110 });
  expect(drawn(win)).toEqual({ top: 1190, bottom: 1300 });
});

it("puts the visible edge on the click in either direction", () => {
  const below = open({ y: 300 }).win.bounds;
  const above = open({ y: 1300 }).win.bounds;
  expect(below.y + 12).toBe(300);
  expect(above.y + above.height - 24).toBe(1300);
});

it("reads its page from the app's own files once installed, so a busy server cannot hold it up", async () => {
  open({ y: 300 });
  expect(pages).toEqual({});
  const dir = mkdtempSync(join(tmpdir(), "point-card-"));
  onTestFinished(() => {
    app.isPackaged = process.resourcesPath = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, "ui"));
  writeFileSync(join(dir, "ui/point.html"), "<title>Wink</title>");
  app.isPackaged = true;
  process.resourcesPath = dir;
  for (let i = 0; i < 2; i++) open({ y: 300 });
  const page = pages.http({ url: "http://127.0.0.1:4820/point.html" });
  expect(page.headers.get("content-type")).toBe("text/html");
  expect(await page.text()).toBe("<title>Wink</title>");
});

function leave(prepare = () => {}) {
  const asked = [];
  const { card, win, send } = open({ y: 300, on: { submit: () => asked.push("submit") } });
  win.webContents.isCrashed = () => win.died;
  win.webContents.send = channel => asked.push(channel);
  prepare(win, send);
  card.destroy();
  return { asked, win, send };
}
const show = (_win, send) => send("point:size", { width: 320, height: 50 });

it("plays the closing, hears nothing more and ends in one closed window", () => {
  const { asked, win, send } = leave(show);
  for (const late of ["point:submit", "point:close"]) send(late, "Late words");
  expect(asked).toEqual(["point:leave"]);
  expect(win.ended).toBeUndefined();
  send("point:left");
  send("point:left");
  expect(win.ended).toBe(1);
});

it("can leave pictures while it stays open, and is out of them before it fades", () => {
  const { card, win, send } = open({ y: 300 });
  show(win, send);
  card.cover(true);
  expect(win.protected).toBe(true);
  card.cover(false);
  expect(win.protected).toBe(false);
  const fading = vi.fn(() => expect(win.protected).toBe(true));
  Object.assign(win.webContents, { isCrashed: () => false, send: fading });
  card.destroy();
  expect(fading).toHaveBeenCalledExactlyOnceWith("point:leave");
});

it.each([
  ["was never shown", () => {}],
  ["is hidden", (win, send) => { show(win, send); win.hidden = true; }],
  ["has died", (win, send) => { show(win, send); win.died = true; }],
])("closes at once when the page %s", (_state, prepare) => {
  const { asked, win } = leave(prepare);
  expect(asked).toEqual([]);
  expect(win.ended).toBe(1);
});

it("closes at once when the page dies on the way out", () => {
  const { win } = leave(show);
  win.webContents.emit("render-process-gone");
  expect(win.ended).toBe(1);
});

it("keeps a returned question open until the person closes it", () => {
  const close = vi.fn();
  const { win, send } = open({ y: 300, on: { close, returned: true } });
  show(win, send);
  win.emit("focus");
  win.emit("blur");
  expect(close).not.toHaveBeenCalled();
  send("point:close");
  expect(close).toHaveBeenCalledOnce();
});

it("closes on focus loss only after the window has had focus", () => {
  const close = vi.fn();
  const { win, send } = open({ y: 300, on: { close } });
  show(win, send);
  win.emit("focus");
  win.emit("move");
  send("point:size", { width: 320, height: 90 });
  expect(close).not.toHaveBeenCalled();
  win.emit("blur");
  win.emit("blur");
  expect(close).toHaveBeenCalledOnce();
});

it("ignores focus loss before the window owns focus and during the front handshake", () => {
  const close = vi.fn();
  const { win, send } = open({
    y: 300,
    on: {
      close,
      front() {
        win.emit("focus");
        win.emit("blur");
      },
    },
  });
  win.emit("focus");
  win.emit("blur");
  show(win, send);
  win.emit("blur");
  expect(close).not.toHaveBeenCalled();
  win.emit("focus");
  win.emit("blur");
  expect(close).toHaveBeenCalledOnce();
});

it("closes on focus loss when showing the window already gave it focus", () => {
  const close = vi.fn();
  const { win, send } = open({ y: 300, on: { close } });
  win.show = () => win.emit("focus");
  show(win, send);
  expect(close).not.toHaveBeenCalled();
  win.emit("blur");
  expect(close).toHaveBeenCalledOnce();
});

it.each(["point:close", "destroy"])("ignores blur after %s starts closing", via => {
  const close = vi.fn();
  const { card, win, send } = open({ y: 300, on: { close } });
  win.webContents.isCrashed = () => false;
  show(win, send);
  win.emit("focus");
  if (via === "destroy") card.destroy();
  else send(via);
  const before = close.mock.calls.length;
  win.emit("blur");
  expect(close).toHaveBeenCalledTimes(before);
});

it("a submitted box disappears without waiting for the closing motion", () => {
  const { card, win, send } = open({ y: 300 });
  show(win, send);
  win.webContents.send = vi.fn();
  card.destroy(true);
  expect(win.ended).toBe(1);
  expect(win.webContents.send).not.toHaveBeenCalled();
});
