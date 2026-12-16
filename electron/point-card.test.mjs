import { expect, it, vi } from "vitest";

const windows = vi.hoisted(() => []);
// oxlint-disable-next-line anti-slop/no-module-mocking -- Electron only exists inside its own process.
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class BrowserWindow extends EventEmitter {
    constructor({ width, height }) {
      super();
      this.size = [width, height];
      this.webContents = Object.assign(new EventEmitter(), {
        ipc: new EventEmitter(), mainFrame: {}, send() {}, setWindowOpenHandler() {},
      });
      windows.push(this);
    }
    removeMenu() {}
    async loadURL(url) { this.webContents.mainFrame.url = url; }
    setBounds(bounds) { this.bounds = bounds; this.size = [bounds.width, bounds.height]; }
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
    screen: { screenToDipPoint: point => point },
    session: { fromPartition: () => ({ setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } }) },
  };
});
import { createPointCard } from "./point-card.mjs";

function open({ x = 600, y, screen = 1392, on }) {
  const card = createPointCard({ page: { getURL: () => "http://127.0.0.1:4820/" }, labels: { face: "" }, close() {}, front() {}, ...on });
  const win = windows.at(-1);
  const view = win.webContents;
  const send = (channel, value) => view.ipc.emit(channel, { senderFrame: view.mainFrame }, value);
  send("point:ready");
  card.spot({
    spot: { x, y }, rect: { x: x - 60, y: y - 16, width: 190, height: 34 },
    area: { x: 0, y: 0, width: 2560, height: screen }, scale: 1,
  });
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
  expect(win.cut).toEqual({ ...corner, width: 360, height: 86 });
});

it("keeps the box 12 from the clicked thing, with room for its shadow below", () => {
  const below = open({ y: 300 }).win.bounds;
  const above = open({ y: 1300 }).win.bounds;
  expect(below.y + 12 - 318).toBe(12);
  expect(1284 - (above.y + above.height - 24)).toBe(12);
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
