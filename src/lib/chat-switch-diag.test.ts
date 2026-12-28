// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Action } from "@/state/store-types";
import { scrollToFollowBottom } from "./bottom-follow";
import { BackNavigation } from "./back-navigation";
import { noteBackStack, noteDispatch, reportChatSwitch, watchChatInput, watchDeadTaps } from "./chat-switch-diag";

function someNonUserPath(action: Action) {
  noteDispatch(action);
}

describe("chat switch diag", () => {
  it("records the hand's time and row IDs without their labels", () => {
    const send = vi.fn();
    const stop = watchChatInput();
    const row = document.body.appendChild(document.createElement("button"));
    row.dataset.sidebarRowId = "b2";
    row.textContent = "private name";
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(row);
    try {
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      row.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      Object.defineProperty(window, "event", { value: new MouseEvent("click"), configurable: true });
      const action: Action = { type: "select", id: "b2" };
      noteDispatch(action);
      reportChatSwitch(action, "b1", "b2", send);
      expect(send.mock.calls[0]![0]).toMatchObject({ down: "b2", up: "b2", handAt: expect.any(Number), queueMs: expect.any(Number), foregroundMs: expect.any(Number), movedPx: 0 });
      expect(JSON.stringify(send.mock.calls)).not.toContain(row.textContent);
    } finally {
      Reflect.deleteProperty(window, "event");
      hit.mockRestore();
      row.remove();
      stop();
    }
  });

  it.each([1000, 60_001])("reports only the first edit within a minute of an unrequested switch (%i ms)", (ms) => {
    const send = vi.fn();
    const stop = watchChatInput();
    const box = document.body.appendChild(document.createElement("textarea"));
    box.dataset.orbitComposer = "";
    box.value = "private words";
    const clock = vi.spyOn(performance, "now").mockReturnValue(150);
    try {
      reportChatSwitch({ type: "deleteBot", botId: "b1" }, "b1", "b2", send);
      for (const offset of [ms, ms + 1]) {
        const event = new InputEvent("input", { bubbles: true, data: box.value });
        Object.defineProperty(event, "timeStamp", { value: 150 + offset });
        box.dispatchEvent(event);
      }
      expect(send).toHaveBeenCalledTimes(ms > 60_000 ? 1 : 2);
      if (ms <= 60_000) expect(send.mock.calls[1]![0]).toMatchObject({ typedAfterMs: ms });
      expect(JSON.stringify(send.mock.calls)).not.toContain(box.value);
    } finally {
      clock.mockRestore();
      box.remove();
      stop();
    }
  });

  it("names the action and the code that dispatched a switch", () => {
    const send = vi.fn();
    const action: Action = { type: "select", id: "marketing" };
    someNonUserPath(action);
    reportChatSwitch(action, "wink", "marketing", send);
    expect(send).toHaveBeenCalledTimes(1);
    const line = send.mock.calls[0]![0];
    expect(line).toMatchObject({ from: "wink", to: "marketing", action: "select", desktop: false, visibility: "visible" });
    expect(line.event).toBeUndefined();
    expect(line.caller.join("\n")).toContain("someNonUserPath");
  });

  it("records the input event a switch ran under", () => {
    const send = vi.fn();
    const action: Action = { type: "select", id: "marketing" };
    // a browser sets window.event while a handler runs; happy-dom does not
    Object.defineProperty(window, "event", { value: new MouseEvent("click"), configurable: true });
    noteDispatch(action);
    Reflect.deleteProperty(window, "event");
    reportChatSwitch(action, "wink", "marketing", send);
    expect(send.mock.calls[0]![0]).toMatchObject({ event: "click" });
  });

  it("names a switch that no select caused, once per action", () => {
    const send = vi.fn();
    const action: Action = { type: "deleteBot", botId: "wink" };
    reportChatSwitch(action, "wink", "marketing", send);
    reportChatSwitch(action, "wink", "marketing", send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ action: "deleteBot" });
    expect(send.mock.calls[0]![0].caller).toBeUndefined();
  });

  it("logs a switch that leaves no chat open", () => {
    const send = vi.fn();
    const action: Action = { type: "deleteBot", botId: "wink" };
    reportChatSwitch(action, "wink", undefined, send);
    expect(send.mock.calls[0]![0]).toMatchObject({ from: "wink", to: "", action: "deleteBot" });
  });
});

let now = 0;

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

function tap(target: Element, live: Element | boolean, x = 40, y = 40) {
  touch("touchstart", target, x, y);
  touch("touchend", target, x, y);
  if (live) (live === true ? target : live).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  vi.advanceTimersByTime(700);
  now += 700;
}

function scroll(target: Element) {
  target.dispatchEvent(stamp(new Event("scroll")));
}

describe("dead tap catcher", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  function chat() {
    vi.useFakeTimers();
    const zone = document.createElement("div");
    const stage = document.createElement("div");
    const page = document.createElement("div");
    page.dataset.phoneChatPage = "wink";
    const row = document.createElement("p");
    page.append(row);
    stage.append(page);
    zone.append(stage);
    document.body.append(zone);
    zone.getBoundingClientRect = () => new DOMRect(0, 0, 390, 600);
    const send = vi.fn();
    const stop = watchDeadTaps(() => zone, send, () => true);
    return { zone, stage, page, row, send, stop };
  }

  it("logs one line after three taps that nothing answered", () => {
    const { row, send, stop } = chat();
    tap(row, false);
    tap(row, false);
    expect(send).not.toHaveBeenCalled();
    tap(row, false);
    tap(row, false);
    expect(send).toHaveBeenCalledTimes(1);
    const line = send.mock.calls[0]![0];
    expect(line).toMatchObject({ kind: "dead-taps", taps: 3, target: "p", prevented: [] });
    expect(line.targetPath.slice(0, 2).map((node: string) => node.split(" ")[0])).toEqual(["p", "div[phoneChatPage]"]);
    stop();
  });

  it.each([
    ["pointerEvents", "none", "pe:none"],
    ["visibility", "hidden", "vis:hidden"],
  ] as const)("names a chat page with %s %s that takes none of the dead taps", (key, value, shown) => {
    const { zone, stage, page, send, stop } = chat();
    page.style[key] = value;
    page.style.transform = "translateX(-390px)";
    page.getBoundingClientRect = () => new DOMRect(-390.4, 56, 390, 600.6);
    stage.getBoundingClientRect = () => new DOMRect(0, 56, 390, 600);
    // happy-dom has no elementsFromPoint; a browser lists the box over the page
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [zone, document.body, document.documentElement] });
    for (let i = 0; i < 3; i++) tap(zone, false);
    Reflect.deleteProperty(document, "elementsFromPoint");
    expect(send).toHaveBeenCalledTimes(1);
    const line = send.mock.calls[0]![0];
    expect(line.stageBox).toMatch(/^div 0,56 390x600 pe:/);
    expect(line.pages).toHaveLength(1);
    expect(line.pages[0]).toMatch(new RegExp(`^div\\[phoneChatPage\\] -390,56 390x601 .*${shown}.* tf:translateX\\(-390px\\)$`));
    expect(line.stack).toEqual(["div", "body", "html"]);
    stop();
  });

  it("logs nothing for taps that click", () => {
    const { row, send, stop } = chat();
    for (let i = 0; i < 6; i++) tap(row, true);
    expect(send).not.toHaveBeenCalled();
    stop();
  });

  it("logs taps a layer beside the chat takes, even when the layer clicks", () => {
    const { send, stop } = chat();
    const scrim = document.createElement("div");
    scrim.id = "scrim";
    document.body.append(scrim);
    for (let i = 0; i < 3; i++) tap(scrim, true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ target: "div#scrim" });
    stop();
  });

  it("logs taps on an inert chat page that click the bare column", () => {
    const { zone, stage, send, stop } = chat();
    stage.inert = true;
    for (let i = 0; i < 3; i++) tap(zone, true);
    expect(send).toHaveBeenCalledTimes(1);
    stop();
  });

  it("skips a tap that stops a glide", () => {
    const { page, row, send, stop } = chat();
    for (let i = 0; i < 3; i++) {
      scroll(page);
      tap(row, false);
    }
    expect(send).not.toHaveBeenCalled();
    stop();
  });

  it("does not count a bottom-follow scroll as an answer", () => {
    const { page, row, send, stop } = chat();
    Object.defineProperty(page, "scrollHeight", { value: 1000 });
    for (let i = 0; i < 3; i++) {
      touch("touchstart", row);
      touch("touchend", row);
      page.scrollTop = 0;
      scrollToFollowBottom(page);
      scroll(page);
      vi.advanceTimersByTime(700);
      now += 700;
    }
    expect(page.scrollTop).toBeGreaterThan(0);
    expect(send).toHaveBeenCalledTimes(1);
    stop();
  });

  it("ignores touch events that carry no touch lists", () => {
    const { row, send, stop } = chat();
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener("error", onError);
    for (const type of ["touchstart", "touchend"]) row.dispatchEvent(new Event(type, { bubbles: true }));
    window.removeEventListener("error", onError);
    expect(errors).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    stop();
  });

  it("re-arms after a live tap and ignores taps outside the chat", () => {
    const { row, send, stop } = chat();
    const drawer = document.createElement("aside");
    document.body.append(drawer);
    tap(row, false);
    tap(row, false);
    tap(row, true);
    tap(drawer, false, 40, 700);
    tap(row, false);
    tap(row, false);
    expect(send).not.toHaveBeenCalled();
    tap(row, false);
    expect(send).toHaveBeenCalledTimes(1);
    stop();
  });

  function drawerSwitch(menu: Element, drawerRow: Element) {
    tap(menu, true);
    touch("touchstart", drawerRow);
    touch("touchend", drawerRow);
    drawerRow.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    reportChatSwitch({ type: "select", id: "marketing" }, "wink", "marketing", vi.fn());
    vi.advanceTimersByTime(700);
    now += 700;
  }

  function drawer() {
    const menu = document.createElement("button");
    const drawerRow = document.createElement("button");
    document.body.append(menu, drawerRow);
    return { menu, drawerRow };
  }

  it("re-arms on a chat switch, so menu and drawer taps do not spend the line", () => {
    const { row, send, stop } = chat();
    const { menu, drawerRow } = drawer();
    tap(row, true);
    drawerSwitch(menu, drawerRow);
    drawerSwitch(menu, drawerRow);
    for (let i = 0; i < 3; i++) tap(row, false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ target: "p", taps: 3 });
    stop();
  });

  it("logs nothing for rapid drawer switches alone", () => {
    const { send, stop } = chat();
    const { menu, drawerRow } = drawer();
    for (let i = 0; i < 7; i++) drawerSwitch(menu, drawerRow);
    expect(send).not.toHaveBeenCalled();
    stop();
  });
});

describe("back unfreeze catcher", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    Reflect.deleteProperty(document, "visibilityState");
  });

  function leave() {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  function frozen() {
    vi.useFakeTimers();
    const zone = document.createElement("div");
    const page = document.createElement("div");
    page.dataset.phoneChatPage = "wink";
    const row = document.createElement("button");
    page.append(row);
    zone.append(page);
    const sheet = document.createElement("div");
    sheet.dataset.usageQuick = "";
    sheet.dataset.closing = "";
    sheet.inert = true;
    document.body.append(zone, sheet);
    zone.getBoundingClientRect = () => new DOMRect(0, 0, 390, 600);
    const send = vi.fn();
    const stop = watchDeadTaps(() => zone, send, () => true, () => sheet.isConnected ? "settings:usage" : "");
    const under = vi.spyOn(document, "elementFromPoint").mockReturnValue(sheet);
    return { row, sheet, send, stop, under };
  }

  // 200 ms apart: the next finger lands before the last tap settles
  function burst(target: Element, taps: number) {
    for (let i = 0; i < taps; i++) {
      touch("touchstart", target);
      touch("touchend", target);
      target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      vi.advanceTimersByTime(200);
      now += 200;
    }
  }

  function settled() {
    vi.advanceTimersByTime(700);
    now += 700;
  }

  it("logs one line when Back follows a fast burst of taps that opened and closed nothing", () => {
    const { row, sheet, send, stop } = frozen();
    burst(row, 5);
    noteBackStack(["popup:usage"]);
    sheet.remove();
    settled();
    expect(send).toHaveBeenCalledTimes(1);
    const line = send.mock.calls[0]![0];
    expect(line).toMatchObject({ kind: "back-unfreeze", cause: "back", closing: ["popup:usage"], before: { view: "settings:usage" }, after: { view: "", layers: [] } });
    expect(line.taps).toHaveLength(5);
    expect(line.taps[0]).toMatchObject({ clicked: true, target: "button" });
    expect(line.taps[0].path[0]).toMatch(/^div.* \{closing,inert/);
    expect(line.before.layers).toEqual([expect.stringMatching(/^div.* \{closing,inert/)]);
    stop();
  });

  it("logs a layer that got stuck with no tap", () => {
    const { row, sheet, send, stop } = frozen();
    sheet.remove();
    burst(row, 1);
    noteBackStack();
    document.body.append(sheet);
    burst(row, 5);
    noteBackStack(["popup:usage"]);
    settled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].taps).toHaveLength(5);
    stop();
  });

  it("logs nothing when the app closes the layer, whose history rewind fires popstate", () => {
    const { row, send, stop } = frozen();
    burst(row, 5);
    noteBackStack();
    window.dispatchEvent(new PopStateEvent("popstate"));
    settled();
    noteBackStack(["drawer"]);
    settled();
    expect(send).not.toHaveBeenCalled();
    stop();
  });

  it("names the layer a real Back closes, and stays quiet when its own UI closes it", () => {
    const { row, sheet, send, stop } = frozen();
    const navigation = new BackNavigation({ pushState: vi.fn(), go: vi.fn() }, noteBackStack);
    const usage = { key: "popup:usage", close: () => sheet.remove() };
    navigation.sync([usage]);
    burst(row, 4);
    navigation.sync([]);
    navigation.pop();
    settled();
    expect(send).not.toHaveBeenCalled();
    navigation.sync([usage]);
    burst(row, 4);
    navigation.pop();
    settled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ closing: ["popup:usage"], before: { layers: [expect.stringMatching(/closing,inert/)] }, after: { layers: [] } });
    stop();
  });

  it("logs nothing for taps in the open media viewer", () => {
    const { row, sheet, send, stop } = frozen();
    delete sheet.dataset.closing;
    sheet.dataset.mediaViewer = "";
    burst(row, 5);
    noteBackStack(["popup:viewer"]);
    settled();
    expect(send).not.toHaveBeenCalled();
    stop();
  });

  it("logs nothing for two taps, or for taps older than 10 s", () => {
    const { row, send, stop } = frozen();
    burst(row, 2);
    noteBackStack(["popup:usage"]);
    settled();
    burst(row, 5);
    vi.advanceTimersByTime(10_000);
    noteBackStack(["popup:usage"]);
    settled();
    expect(send).not.toHaveBeenCalled();
    stop();
  });

  it("logs one line when the app is left after a fast burst of taps, and not again at Back", () => {
    const { row, send, stop } = frozen();
    burst(row, 5);
    leave();
    noteBackStack(["popup:usage"]);
    settled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ kind: "back-unfreeze", cause: "hidden", closing: [], before: { view: "settings:usage" }, visibility: "hidden" });
    expect(send.mock.calls[0]![0].taps).toHaveLength(5);
    stop();
  });

  it("logs nothing when the app is left after two taps, with the viewer open, or when it comes back", () => {
    const { row, sheet, send, stop } = frozen();
    burst(row, 2);
    leave();
    settled();
    delete sheet.dataset.closing;
    sheet.dataset.mediaViewer = "";
    burst(row, 5);
    leave();
    settled();
    Reflect.deleteProperty(document, "visibilityState");
    burst(row, 5);
    document.dispatchEvent(new Event("visibilitychange"));
    settled();
    expect(send).not.toHaveBeenCalled();
    stop();
  });

  it("reads nothing off the page while taps land", () => {
    const { row, stop, under } = frozen();
    const reads = [under, vi.spyOn(document, "querySelectorAll"), vi.spyOn(document, "querySelector"), vi.spyOn(window, "getComputedStyle")];
    burst(row, 8);
    expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 0, 0, 0]);
    stop();
  });
});
