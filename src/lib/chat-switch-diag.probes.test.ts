// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { noteBackStack, watchDeadTaps } from "./chat-switch-diag";

let now = 1_000_000;
let hit: Element | null = null;

function stamp<E extends Event>(event: E): E {
  Object.defineProperty(event, "timeStamp", { value: now });
  return event;
}
function touch(type: string, target: Element, x = 40, y = 40) {
  const event = stamp(new Event(type, { bubbles: true, cancelable: true }));
  const point = { clientX: x, clientY: y };
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [point] });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  target.dispatchEvent(event);
}
function wait(ms: number) {
  now += ms;
  vi.advanceTimersByTime(ms);
}
// touchstart, touchend 60 ms later, click right after: no settle
function press(target: Element, click = true) {
  hit = target;
  touch("touchstart", target);
  wait(60);
  touch("touchend", target);
  if (click) target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}
function back() {
  noteBackStack(["popup:1"]);
  window.dispatchEvent(stamp(new PopStateEvent("popstate")));
}
// the app closes or opens a layer itself: the stack changes now, its history rewind lands later
function rewind() {
  window.dispatchEvent(stamp(new PopStateEvent("popstate")));
}
function el(tag: string, data: Record<string, string> = {}) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(data)) node.dataset[key] = value;
  return node;
}

function scene() {
  vi.useFakeTimers();
  const zone = el("div");
  const page = el("div", { phoneChatPage: "wink" });
  const row = el("p");
  page.append(row);
  zone.append(page);
  document.body.append(zone);
  zone.getBoundingClientRect = () => new DOMRect(0, 0, 390, 800);
  vi.spyOn(document, "elementFromPoint").mockImplementation(() => hit);
  const send = vi.fn();
  return { zone, page, row, send };
}
const lines = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map((call) => call[0]).filter((line) => line.kind === "back-unfreeze");

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "visibilityState");
});

describe("gate probes: false lines in normal use", () => {
  // a sheet closed by its own scrim: the app drops the layer, then rewinds history, so popstate follows the tap
  function sheetScene() {
    const s = scene();
    const scrim = el("div", { scrim: "" });
    const sheet = el("div", { usageQuick: "" });
    const label = el("span");
    sheet.append(label);
    document.body.append(scrim, sheet);
    scrim.addEventListener("click", () => {
      sheet.remove();
      scrim.remove();
      noteBackStack();
      setTimeout(rewind, 20);
    });
    return { ...s, scrim, sheet, label };
  }

  it("P1 two plain taps in an open sheet, then its scrim closes it: no line", () => {
    const s = sheetScene();
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    press(s.label);
    wait(900);
    press(s.label);
    wait(900);
    press(s.scrim);
    wait(2000);
    expect(lines(s.send)).toEqual([]);
    stop();
  });

  it("P1b one plain tap in an open sheet, then its scrim closes it: no line", () => {
    const s = sheetScene();
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    press(s.label);
    wait(900);
    press(s.scrim);
    wait(2000);
    expect(lines(s.send)).toEqual([]);
    stop();
  });

  it("P2 a tap opens a sheet and a second tap 300 ms later closes it by its scrim: no line", () => {
    const s = scene();
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    const opener = el("div");
    s.page.append(opener);
    const scrim = el("div", { scrim: "" });
    const sheet = el("div", { usageQuick: "" });
    opener.addEventListener("click", () => { document.body.append(scrim, sheet); noteBackStack(); });
    scrim.addEventListener("click", () => {
      sheet.remove();
      scrim.remove();
      noteBackStack();
      setTimeout(rewind, 20);
    });
    press(opener);
    wait(300);
    press(scrim);
    wait(2000);
    expect(lines(s.send)).toEqual([]);
    stop();
  });

  it("P3 two taps under 600 ms apart that open then close a menu, then Back 3 s later: no line", () => {
    const s = scene();
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    const menu = el("div");
    menu.setAttribute("role", "menu");
    s.row.addEventListener("click", () => (menu.isConnected ? menu.remove() : document.body.append(menu)));
    press(s.row);
    wait(300);
    press(s.row);
    wait(3000);
    back();
    wait(2000);
    expect(lines(s.send)).toEqual([]);
    stop();
  });
});

describe("gate probes: a real freeze still writes its line", () => {
  // a stuck overlay; the app's Back handler (registered first) clears it
  function frozen(when: "before-watch" | "later" = "before-watch") {
    const s = scene();
    const overlay = el("div", { usageQuick: "", closing: "" });
    overlay.inert = true;
    const stick = () => document.body.append(overlay);
    if (when === "before-watch") stick();
    window.addEventListener("popstate", () => overlay.remove(), { once: true });
    const stop = watchDeadTaps(() => s.zone, s.send, () => true, () => (overlay.isConnected ? "settings:usage" : ""));
    return { ...s, overlay, stick, stop };
  }

  it("F0 three spaced dead taps, then Back: one line, before shows the stuck overlay", () => {
    const s = frozen();
    for (let i = 0; i < 3; i++) {
      press(s.row);
      wait(900);
    }
    back();
    wait(2000);
    expect(lines(s.send)).toHaveLength(1);
    expect(lines(s.send)[0].before).toMatchObject({ view: "settings:usage" });
    expect(lines(s.send)[0].before.layers.join()).toContain("closing");
    s.stop();
  });

  it("F1 the overlay sticks with no tap (a swipe or a late close), then 2 spaced dead taps, then Back: one line", () => {
    const s = frozen("later");
    press(s.row);
    wait(900);
    s.stick();
    for (let i = 0; i < 2; i++) {
      press(s.row);
      wait(900);
    }
    back();
    wait(2000);
    expect(lines(s.send)).toHaveLength(1);
    s.stop();
  });

  it("F2 the overlay sticks with no tap, then 5 fast dead taps (250 ms apart), 1.5 s pause, Back: one line", () => {
    const s = frozen("later");
    press(s.row);
    wait(900);
    s.stick();
    for (let i = 0; i < 5; i++) {
      press(s.row);
      wait(190);
    }
    wait(1500);
    back();
    wait(2000);
    expect(lines(s.send)).toHaveLength(1);
    s.stop();
  });

  it("F3 a reply streams in an open details block (no tap), then 5 fast dead taps, pause, Back: one line", () => {
    const s = frozen();
    press(s.row);
    wait(900);
    const details = document.createElement("details");
    details.open = true;
    s.page.append(details);
    for (let i = 0; i < 5; i++) {
      press(s.row);
      wait(190);
    }
    wait(1500);
    back();
    wait(2000);
    expect(lines(s.send)).toHaveLength(1);
    s.stop();
  });

  it("F4 the overlay sticks with no tap, 4 fast dead taps, Back 300 ms after the last: before shows the stuck overlay", () => {
    const s = frozen("later");
    press(s.row);
    wait(900);
    s.stick();
    for (let i = 0; i < 4; i++) {
      press(s.row);
      wait(190);
    }
    wait(50);
    back();
    wait(2000);
    expect(lines(s.send)).toHaveLength(1);
    expect(lines(s.send)[0].before).toMatchObject({ view: "settings:usage" });
    s.stop();
  });

  it("F5 5 fast dead taps on a frozen page that was already scanned, pause, Back: one line", () => {
    const s = frozen();
    press(s.row);
    wait(900);
    for (let i = 0; i < 5; i++) {
      press(s.row);
      wait(190);
    }
    wait(1500);
    back();
    wait(2000);
    expect(lines(s.send)).toHaveLength(1);
    expect(lines(s.send)[0].before).toMatchObject({ view: "settings:usage" });
    s.stop();
  });

  it("H1 the overlay sticks, 5 fast dead taps, the app is left without a popstate: one hidden line", () => {
    const s = frozen();
    press(s.row);
    wait(900);
    for (let i = 0; i < 5; i++) {
      press(s.row);
      wait(190);
    }
    wait(1500);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    wait(2000);
    expect(lines(s.send)).toHaveLength(1);
    expect(lines(s.send)[0]).toMatchObject({ cause: "hidden", before: { view: "settings:usage" } });
    s.stop();
  });
});

describe("gate probes: media viewer", () => {
  function viewerScene() {
    const s = scene();
    const tile = el("button", { mediaKey: "a.png" });
    const viewer = el("div", { mediaViewer: "" });
    const img = el("img");
    viewer.append(img);
    tile.addEventListener("click", () => { document.body.append(viewer); noteBackStack(); });
    window.addEventListener("popstate", () => viewer.remove(), { once: true });
    s.page.append(tile);
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    return { ...s, tile, viewer, img, stop };
  }

  it("V1 open the viewer, 2 spaced taps on the picture, Back: no line", () => {
    const s = viewerScene();
    press(s.tile);
    wait(900);
    press(s.img);
    wait(900);
    press(s.img);
    wait(900);
    back();
    wait(2000);
    expect(s.send).not.toHaveBeenCalled();
    s.stop();
  });

  it("V2 open the viewer and double-tap the picture right away (all under 600 ms), Back 300 ms later: no line", () => {
    const s = viewerScene();
    press(s.tile);
    wait(250);
    press(s.img);
    wait(190);
    press(s.img);
    wait(300);
    back();
    wait(2000);
    expect(s.send).not.toHaveBeenCalled();
    s.stop();
  });

  it("V3 viewer already open when the watcher starts, 2 spaced taps, Back: no line", () => {
    const s = scene();
    const viewer = el("div", { mediaViewer: "" });
    document.body.append(viewer);
    window.addEventListener("popstate", () => viewer.remove(), { once: true });
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    press(viewer);
    wait(900);
    press(viewer);
    wait(900);
    back();
    wait(2000);
    expect(lines(s.send)).toEqual([]);
    stop();
  });
});

describe("gate probes: work per touch", () => {
  it("W1 reads nothing off the page on touchstart, touchend, click or settle", () => {
    const s = scene();
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    press(s.row);
    wait(900);
    const spies = [vi.spyOn(document, "elementFromPoint"), vi.spyOn(document, "querySelectorAll"), vi.spyOn(document, "querySelector"), vi.spyOn(window, "getComputedStyle")];
    const reads = () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    press(s.row);
    expect(reads()).toBe(0);
    wait(200);
    press(s.row);
    wait(700);
    expect(reads()).toBe(0);
    stop();
  });
});

describe("a menu opened and closed under 600 ms", () => {
  it("X2 three taps that open and close a menu, then Back: no line", () => {
    const s = scene();
    const stop = watchDeadTaps(() => s.zone, s.send, () => true);
    const menu = el("div");
    menu.setAttribute("role", "menu");
    s.row.addEventListener("click", () => { if (menu.isConnected) menu.remove(); else document.body.append(menu); noteBackStack(); });
    press(s.row);
    wait(300);
    press(s.row);
    wait(300);
    press(s.row);
    wait(3000);
    back();
    wait(2000);
    expect(lines(s.send)).toEqual([]);
    stop();
  });

});
