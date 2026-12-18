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
    constructor({ width, height }) {
      super();
      this.size = [width, height];
      this.webContents = Object.assign(new EventEmitter(), {
        ipc: Object.assign(new EventEmitter(), {
          handle(channel, run) { this[channel] = run; }, removeHandler(channel) { delete this[channel]; },
        }),
        mainFrame: {}, send() {}, setWindowOpenHandler() {},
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
    show() {}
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
    screen: { screenToDipPoint: point => point, getDisplayMatching: () => ({ workArea: work.area }) },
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
import { createPointCard } from "./point-card.mjs";

function open({ x = 600, y, screen = 1392, marked, rect = { x: x - 60, y: y - 16, width: 190, height: 34 }, on }) {
  const card = createPointCard({ page: { getURL: () => "http://127.0.0.1:4820/" }, labels: { face: "" }, close() {}, front() {}, ...on });
  const win = windows.at(-1);
  const view = win.webContents;
  const send = (channel, value) => view.ipc.emit(channel, { senderFrame: view.mainFrame }, value);
  send("point:ready");
  work.area = { x: 0, y: 0, width: 2560, height: screen };
  card.spot({ spot: { x, y }, rect, area: work.area, scale: 1, marked });
  const grow = height => view.ipc["point:grow"]({ senderFrame: view.mainFrame }, height);
  return { card, win, send, grow };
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

it("grows the cut with the answer up to the cap, then keeps it, and never shrinks it", () => {
  const { win, send, grow } = open({ y: 300 });
  send("point:size", { width: 472, height: 384 });
  expect(drawn(win)).toEqual({ top: 300, bottom: 684 });
  expect(grow(600)).toBe(600);
  expect(drawn(win)).toEqual({ top: 300, bottom: 900 });
  expect(grow(5000)).toBe(835 - 36);
  expect(grow(200)).toBe(835 - 36);
  expect(win.bounds.height).toBe(835);
  expect(drawn(win)).toEqual({ top: 300, bottom: 300 + 835 - 36 });
});

it.each([
  ["below a spot near the bottom edge grows down to it, then up", { y: 1000 }, 384, { top: 1000, bottom: 1384 }, { top: 1392 - 799, bottom: 1392 }],
  ["above a spot grows up", { y: 1300 }, 384, { top: 916, bottom: 1300 }, { top: 1300 - 799, bottom: 1300 }],
  ["above an area marked near the top edge grows up to it, then down",
    { y: 400, marked: true, rect: { x: 540, y: 400, width: 190, height: 200 } }, 364, { top: 24, bottom: 388 }, { top: 12, bottom: 811 }],
])("a box %s, staying on the screen", (_case, spot, height, start, grown) => {
  const { win, send, grow } = open(spot);
  send("point:size", { width: 472, height });
  expect(win.bounds.height).toBe(835);
  expect(drawn(win)).toEqual(start);
  grow(5000);
  expect(drawn(win)).toEqual(grown);
});

it("keeps a dragged box where it was left, and its answer on the screen it was left on", () => {
  const { win, send, grow } = open({ y: 300 });
  const shifts = [];
  win.webContents.send = (channel, value) => { if (channel === "point:shift") shifts.push(value); };
  send("point:size", { width: 472, height: 384 });
  win.bounds = { ...win.bounds, y: 900 };
  win.emit("moved");
  expect(drawn(win)).toEqual({ top: 912, bottom: 1296 });
  expect(shifts).toEqual([912 - 12 - win.bounds.y]);
  grow(5000);
  expect(drawn(win)).toEqual({ top: 1392 - 799 - 24, bottom: 1392 - 24 });
});

it("opens no window menu once there is a top bar", () => {
  const { win, send } = open({ y: 300, on: { submit() {} } });
  const preventDefault = vi.fn();
  win.emit("system-context-menu", { preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  send("point:submit", "Placeholder question");
  win.emit("system-context-menu", { preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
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
  const { card, win, send } = open({ y: 300, on: Object.fromEntries(["submit", "open"].map(name => [name, () => asked.push(name)])) });
  win.webContents.isCrashed = () => win.died;
  win.webContents.send = channel => asked.push(channel);
  prepare(win, send);
  card.destroy();
  return { asked, win, send };
}
const show = (_win, send) => send("point:size", { width: 320, height: 50 });

it("plays the closing, hears nothing more and ends in one closed window", () => {
  const { asked, win, send } = leave(show);
  for (const late of ["point:submit", "point:open", "point:close"]) send(late, "Late words");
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

it.each(["before sending", "while streaming", "after a reply"])(
  "closes on focus loss %s after the window has had focus",
  phase => {
    const close = vi.fn();
    const { card, win, send } = open({ y: 300, on: { close, submit() {} } });
    show(win, send);
    win.emit("focus");
    if (phase !== "before sending") {
      send("point:submit", "What is this?");
      card.post({ type: "chat", rows: [{ id: "1", text: "Answer", streaming: phase === "while streaming" }] });
    }
    win.emit("move");
    send("point:size", { width: 472, height: 384 });
    expect(close).not.toHaveBeenCalled();
    win.emit("blur");
    expect(close).toHaveBeenCalledOnce();
    win.emit("blur");
    expect(close).toHaveBeenCalledOnce();
  },
);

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

it.each(["point:close", "point:open", "destroy"])("ignores blur after %s starts closing", via => {
  const close = vi.fn();
  const { card, win, send } = open({ y: 300, on: { close, open() {} } });
  win.webContents.isCrashed = () => false;
  show(win, send);
  win.emit("focus");
  if (via === "destroy") card.destroy();
  else send(via);
  const before = close.mock.calls.length;
  win.emit("blur");
  expect(close).toHaveBeenCalledTimes(before);
});
