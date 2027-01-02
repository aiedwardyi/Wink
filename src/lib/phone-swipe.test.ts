import "@/components/ProfileFields.test-dom.ts";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, useRef } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SWIPE_EDGE,
  dragOffset,
  drawerOffset,
  drawerSwipeCloses,
  hapticTick,
  lockAxis,
  neighborId,
  saveVibration,
  sheetSwipeCloses,
  swipeChatIds,
  swipeBlocked,
  swipeStep,
  vibrationEnabled,
} from "./phone-swipe";
import { useDrawerSwipe, usePhoneSwipe, useSheetSwipe } from "./use-phone-swipe";
import { userSectionId } from "./sidebar-layout";
import { joinedSelection } from "./team-rooms";

const here = dirname(fileURLToPath(import.meta.url));

function fakeWindow({ width = 400, reduced = false, vibrate = vi.fn() as ((ms: number) => boolean) | undefined } = {}) {
  const matchMedia = (query: string) => ({
    matches: query.includes("reduced-motion") ? reduced : width < 768,
  });
  return { win: { matchMedia, navigator: { vibrate } } as unknown as typeof window, vibrate };
}

function memoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const values = new Map<string, string>();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) };
}

function setWidth(width: number) {
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height: 800 });
}

describe("lockAxis", () => {
  it("waits for the slop", () => {
    expect(lockAxis(4, 3)).toBeNull();
  });

  it("locks horizontal only when x leads", () => {
    expect(lockAxis(-20, 5)).toBe("x");
    expect(lockAxis(5, 20)).toBe("y");
  });

  it("gives a diagonal tie to vertical scroll", () => {
    expect(lockAxis(12, 12)).toBe("y");
  });
});

describe("swipeStep", () => {
  it("snaps back below the distance threshold", () => {
    expect(swipeStep(-100, 0.1, 400)).toBe(0);
  });

  it("goes next on a long left drag, previous on a long right drag", () => {
    expect(swipeStep(-130, 0.1, 400)).toBe(1);
    expect(swipeStep(130, 0.1, 400)).toBe(-1);
  });

  it("commits a short fast flick", () => {
    expect(swipeStep(-40, -0.8, 400)).toBe(1);
  });

  it("ignores a flick too short to be intentional", () => {
    expect(swipeStep(-12, -0.8, 400)).toBe(0);
  });

  it("cancels when the release flicks back the other way", () => {
    expect(swipeStep(-200, 0.6, 400)).toBe(0);
  });
});

describe("drawerSwipeCloses", () => {
  it("closes past the distance threshold toward the drawer's edge", () => {
    expect(drawerSwipeCloses(-128, -0.1, 320, "left")).toBe(true);
    expect(drawerSwipeCloses(128, 0.1, 320, "right")).toBe(true);
  });

  it("springs back from a short slow drag", () => {
    expect(drawerSwipeCloses(-32, -0.1, 320, "left")).toBe(false);
    expect(drawerSwipeCloses(32, 0.1, 320, "right")).toBe(false);
  });

  it("closes on a short fast flick", () => {
    expect(drawerSwipeCloses(-40, -0.8, 320, "left")).toBe(true);
    expect(drawerSwipeCloses(40, 0.8, 320, "right")).toBe(true);
  });

  it("never closes on a drag toward the open side", () => {
    expect(drawerSwipeCloses(200, 0.8, 320, "left")).toBe(false);
    expect(drawerSwipeCloses(-200, -0.8, 320, "right")).toBe(false);
  });

  it("springs back when the release flicks the other way", () => {
    expect(drawerSwipeCloses(-200, 0.6, 320, "left")).toBe(false);
  });
});

describe("drawerOffset", () => {
  it("follows the finger toward the drawer's edge only", () => {
    expect(drawerOffset(-90, "left")).toBe(-90);
    expect(drawerOffset(90, "left")).toBe(0);
    expect(drawerOffset(90, "right")).toBe(90);
    expect(drawerOffset(-90, "right")).toBe(0);
  });
});

describe("sheetSwipeCloses", () => {
  it("closes past a third of the sheet's height", () => {
    expect(sheetSwipeCloses(190, 0.1, 600)).toBe(true);
    expect(sheetSwipeCloses(170, 0.1, 600)).toBe(false);
  });

  it("closes on a short fast flick down", () => {
    expect(sheetSwipeCloses(40, 0.8, 600)).toBe(true);
    expect(sheetSwipeCloses(12, 0.8, 600)).toBe(false);
  });

  it("never closes upward or when the release flicks back up", () => {
    expect(sheetSwipeCloses(-300, -0.8, 600)).toBe(false);
    expect(sheetSwipeCloses(300, -0.6, 600)).toBe(false);
  });
});

describe("neighborId", () => {
  const ids = ["a", "b", "c"];

  it("follows sidebar order", () => {
    expect(neighborId(ids, "b", 1)).toBe("c");
    expect(neighborId(ids, "b", -1)).toBe("a");
  });

  it("stops at both ends without wrapping", () => {
    expect(neighborId(ids, "c", 1)).toBeNull();
    expect(neighborId(ids, "a", -1)).toBeNull();
  });

  it("does nothing for a bot missing from the list", () => {
    expect(neighborId(ids, "zz", 1)).toBeNull();
  });
});

describe("dragOffset", () => {
  it("rubber-bands past an end", () => {
    expect(dragOffset(-90, true)).toBe(-90);
    expect(dragOffset(-90, false)).toBe(-30);
  });
});

describe("swipeChatIds", () => {
  const work = userSectionId("Work");
  const order = { sectionOrder: ["unassigned", work], itemOrder: { unassigned: ["bot:b", "group:room", "bot:a"], [work]: ["bot:d", "bot:c"] } };
  const bots = [
    { id: "a" },
    { id: "b" },
    { id: "c", section: "Work" },
    { id: "d", section: "Work" },
    { id: "e", pinned: true },
    { id: "old", hidden: true },
    { id: "older", hidden: true },
  ];

  it("lists bots and rooms in sidebar order with sections and tiers, skipping archived bots", () => {
    expect(swipeChatIds(bots, [{ id: "room" }], order, "a")).toEqual(["e", "b", "room", "a", "d", "c"]);
  });

  it("swipes to a pinned group of another PC last, where the list draws it", () => {
    const pinned = [{ id: "wink", chiefOfStaff: true }, { id: "one", pinned: true }, { id: "two", pinned: true }];
    expect(swipeChatIds(pinned, [{ id: joinedSelection("tk"), pinned: true }], { sectionOrder: [], itemOrder: {} }, "wink")).toEqual(["wink", "one", "two", joinedSelection("tk")]);
  });

  it("moves between archived bots from an archived bot", () => {
    expect(swipeChatIds(bots, [{ id: "room" }], order, "old")).toEqual(["old", "older"]);
  });
});

describe("swipeBlocked", () => {
  beforeEach(() => {
    setWidth(400);
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    document.body.innerHTML = "";
  });

  function mount(html: string): Element {
    document.body.innerHTML = html;
    return document.querySelector("#t")!;
  }

  it("allows plain transcript content", () => {
    expect(swipeBlocked(mount(`<div><p id="t">hi</p></div>`), 200)).toBe(false);
  });

  it("blocks near either screen edge", () => {
    const target = mount(`<p id="t">hi</p>`);
    expect(swipeBlocked(target, SWIPE_EDGE - 1)).toBe(true);
    expect(swipeBlocked(target, 400 - SWIPE_EDGE + 1)).toBe(true);
  });

  it("blocks the composer and text fields", () => {
    expect(swipeBlocked(mount(`<div data-orbit-composer-frame><button id="t">send</button></div>`), 200)).toBe(true);
    expect(swipeBlocked(mount(`<textarea id="t"></textarea>`), 200)).toBe(true);
  });

  it("blocks inside horizontally scrollable content", () => {
    const target = mount(`<div id="wide" style="overflow-x: auto"><span id="t">wide</span></div>`);
    const wide = document.querySelector("#wide")!;
    Object.defineProperty(wide, "scrollWidth", { configurable: true, value: 900 });
    Object.defineProperty(wide, "clientWidth", { configurable: true, value: 300 });
    expect(swipeBlocked(target, 200)).toBe(true);
  });

  it.each([
    ["table", `<div id="wide" style="overflow-x: auto"><table><tbody><tr><td id="t">x</td></tr></tbody></table></div>`],
    ["code block", `<pre id="wide" style="overflow-x: auto"><code id="t">x</code></pre>`],
  ])("swipes on a %s that fits and blocks one that scrolls sideways", (_kind, html) => {
    const target = mount(html);
    expect(swipeBlocked(target, 200)).toBe(false);
    const wide = document.querySelector("#wide")!;
    Object.defineProperty(wide, "scrollWidth", { configurable: true, value: 900 });
    Object.defineProperty(wide, "clientWidth", { configurable: true, value: 300 });
    expect(swipeBlocked(target, 200)).toBe(true);
  });

  it("blocks while text is selected", () => {
    const target = mount(`<p id="t">select me</p>`);
    const range = document.createRange();
    range.selectNodeContents(target);
    window.getSelection()!.addRange(range);
    expect(swipeBlocked(target, 200)).toBe(true);
  });
});

describe("hapticTick", () => {
  it("pulses about 10ms on a phone", () => {
    const { win, vibrate } = fakeWindow();
    hapticTick(win);
    expect(vibrate).toHaveBeenCalledWith(10);
  });

  it("stays still on desktop widths and with reduced motion", () => {
    const desktop = fakeWindow({ width: 1200 });
    hapticTick(desktop.win);
    const reduced = fakeWindow({ reduced: true });
    hapticTick(reduced.win);
    expect(desktop.vibrate).not.toHaveBeenCalled();
    expect(reduced.vibrate).not.toHaveBeenCalled();
  });

  it("is a no-op where vibrate is unsupported", () => {
    const { win } = fakeWindow({ vibrate: undefined });
    expect(() => hapticTick(win)).not.toThrow();
  });

  it("stays still when the Vibration setting is off", () => {
    const store = memoryStorage();
    saveVibration(false, store);
    const { win, vibrate } = fakeWindow();
    hapticTick(win, store);
    expect(vibrate).not.toHaveBeenCalled();
    saveVibration(true, store);
    hapticTick(win, store);
    expect(vibrate).toHaveBeenCalledWith(10);
  });

  it("fires on send in the composer", () => {
    const composer = readFileSync(join(here, "../components/Composer.tsx"), "utf8");
    const send = composer.slice(composer.indexOf("  const send = ("), composer.indexOf("  const previewTerminalSend"));
    expect(send).toContain("hapticTick();");
  });
});

describe("vibration setting", () => {
  it("defaults on and persists per device", () => {
    const store = memoryStorage();
    expect(vibrationEnabled(store)).toBe(true);
    saveVibration(false, store);
    expect(vibrationEnabled(store)).toBe(false);
    saveVibration(true, store);
    expect(vibrationEnabled(store)).toBe(true);
  });

  it("stays on when storage throws", () => {
    const broken = { getItem: () => { throw new Error("denied"); } };
    expect(vibrationEnabled(broken)).toBe(true);
  });

  it("keeps Vibration Off in memory when storage rejects the write", () => {
    saveVibration(true, memoryStorage());
    const broken = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
    };
    saveVibration(false, broken);
    const { win, vibrate } = fakeWindow();
    hapticTick(win, broken);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("keeps Vibration Off when storage reads but rejects the write, or is missing", () => {
    const readOnly = { getItem: () => null, setItem: () => { throw new Error("denied"); } };
    saveVibration(false, readOnly);
    expect(vibrationEnabled(readOnly)).toBe(false);
    expect(vibrationEnabled(null)).toBe(false);
    saveVibration(true, null);
    expect(vibrationEnabled(null)).toBe(true);
  });

  it("is a switch in Settings > General", () => {
    const modal = readFileSync(join(here, "../components/SettingsModal.tsx"), "utf8");
    const general = modal.slice(modal.indexOf('section === "general"'), modal.indexOf('section === "connections"'));
    expect(general).toContain("<VibrationRow />");
    const row = modal.slice(modal.indexOf("function VibrationRow()"), modal.indexOf("function ExperimentalFeaturesRow()"));
    expect(row).toContain('role="switch"');
    expect(row).toContain("saveVibration(!on)");
  });
});

describe("usePhoneSwipe", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let select: ReturnType<typeof vi.fn<(id: string) => void>>;
  let vibrate: ReturnType<typeof vi.fn>;
  let ids: string[];
  const order = () => ids;

  function Harness({ botId, showStage = true }: { botId: string; showStage?: boolean }) {
    const stage = usePhoneSwipe(botId, true, select, undefined, order);
    if (!showStage) return null;
    return createElement("div", { ref: stage, id: "stage" }, createElement("p", { id: "msg" }, "hello"));
  }

  function render(botId: string) {
    act(() => root.render(createElement(Harness, { botId })));
  }

  function touch(type: string, x: number, y: number, timeStamp: number) {
    const target = document.querySelector("#msg")!;
    const event = new Event(type, { bubbles: true, cancelable: true });
    const point = { clientX: x, clientY: y };
    Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [point] });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    target.dispatchEvent(event);
  }

  function swipe(points: [number, number][]) {
    points.forEach(([x, y], index) => touch(index === 0 ? "touchstart" : "touchmove", x, y, index * 16));
    touch("touchend", 0, 0, points.length * 16);
  }

  beforeEach(() => {
    setWidth(400);
    select = vi.fn<(id: string) => void>();
    vibrate = vi.fn();
    Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
    ids = ["a", "b", "c"];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    setWidth(1024);
  });

  it("switches to the next bot on a left swipe", () => {
    render("a");
    swipe([[300, 200], [260, 202], [200, 204], [150, 205]]);
    expect(select).toHaveBeenCalledWith("b");
  });

  it("follows the store order, not the rows a menu search left in the page", () => {
    const rows = document.createElement("div");
    rows.innerHTML = `
      <div data-sidebar-row-kind="bot" data-sidebar-row-id="a"></div>
      <div data-sidebar-row-kind="bot" data-sidebar-row-id="c"></div>`;
    document.body.prepend(rows);
    render("a");
    swipe([[300, 200], [260, 202], [200, 204], [150, 205]]);
    expect(select).toHaveBeenCalledWith("b");
  });

  it("swipes inside a bot no row shows", () => {
    ids = ["x", "y"];
    render("x");
    swipe([[300, 200], [260, 202], [200, 204], [150, 205]]);
    expect(select).toHaveBeenCalledWith("y");
  });

  it("switches to the previous bot on a right swipe", () => {
    render("c");
    swipe([[100, 200], [140, 200], [200, 200], [260, 200]]);
    expect(select).toHaveBeenCalledWith("b");
  });

  it("lets a vertical start scroll", () => {
    render("a");
    swipe([[300, 200], [298, 240], [200, 260], [120, 270]]);
    expect(select).not.toHaveBeenCalled();
  });

  it("snaps back from a short slow drag", () => {
    render("a");
    swipe([[300, 200], [290, 200], [280, 200], [270, 200], [265, 200]]);
    expect(select).not.toHaveBeenCalled();
    expect((document.querySelector("#stage") as HTMLElement).style.transform).toBe("");
  });

  it("snaps back from a flick the finger held still before lifting", () => {
    render("a");
    [[300, 200], [280, 200], [260, 200], [240, 200]].forEach(([x, y], index) => touch(index ? "touchmove" : "touchstart", x!, y!, index * 16));
    touch("touchend", 0, 0, 548);
    expect(select).not.toHaveBeenCalled();
    [[300, 200], [280, 200], [260, 200], [240, 200]].forEach(([x, y], index) => touch(index ? "touchmove" : "touchstart", x!, y!, 1000 + index * 16));
    touch("touchend", 0, 0, 1064);
    expect(select).toHaveBeenCalledWith("b");
  });

  it("moves the menu button with the chat through a drag and its snap back", async () => {
    const menu = document.createElement("button");
    document.body.append(menu);
    const rider = { current: menu };
    function Ridden() {
      const stage = usePhoneSwipe("a", true, select, rider, order);
      return createElement("div", { ref: stage, id: "stage" }, createElement("p", { id: "msg" }, "hello"));
    }
    act(() => root.render(createElement(Ridden)));
    const stage = document.querySelector<HTMLElement>("#stage")!;
    [[300, 200], [280, 200], [240, 200]].forEach(([x, y], index) => touch(index ? "touchmove" : "touchstart", x!, y!, index * 16));
    await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    expect(stage.style.transform).toMatch(/^translateX\(-\d/);
    expect(menu.style.transform).toBe(stage.style.transform);
    touch("touchcancel", 0, 0, 48);
    expect(stage.style.transform).toBe("");
    expect(menu.style.transform).toBe("");
    const app = readFileSync(join(here, "../App.tsx"), "utf8");
    expect(app).toContain("usePhoneSwipe(id, enabled, select, rider, order, showPeek);");
    expect(app).toContain("rider={menuButtonRef} order={swipeOrder} onSelect={selectSwipe}");
  });

  it("stops at the last bot", () => {
    render("c");
    swipe([[300, 200], [260, 200], [200, 200], [150, 200]]);
    expect(select).not.toHaveBeenCalled();
  });

  it("does nothing on desktop widths", () => {
    setWidth(1200);
    render("a");
    swipe([[300, 200], [260, 200], [200, 200], [150, 200]]);
    expect(select).not.toHaveBeenCalled();
  });

  it("vibrates when the bot changes", () => {
    render("a");
    render("b");
    expect(vibrate).toHaveBeenCalledWith(10);
  });

  it("stays off while disabled (drawer open) and works again once enabled", () => {
    function Gated({ enabled }: { enabled: boolean }) {
      const stage = usePhoneSwipe("a", enabled, select, undefined, order);
      return createElement("div", { ref: stage, id: "stage" }, createElement("p", { id: "msg" }, "hello"));
    }
    act(() => root.render(createElement(Gated, { enabled: false })));
    swipe([[300, 200], [260, 202], [200, 204], [150, 205]]);
    expect(select).not.toHaveBeenCalled();
    act(() => root.render(createElement(Gated, { enabled: true })));
    swipe([[300, 200], [260, 202], [200, 204], [150, 205]]);
    expect(select).toHaveBeenCalledWith("b");
  });

  it("is turned off by the open drawer in App", () => {
    const app = readFileSync(join(here, "../App.tsx"), "utf8");
    const overlay = app.slice(app.indexOf("const nativeViewOverlayOpen ="), app.indexOf("const swipeChatId"));
    expect(overlay).toContain("drawerOpen ||");
    expect(app).toContain("enabled={!terminalCovers && !nativeViewOverlayOpen}");
  });

  it("rebinds after the stage node is replaced (e.g. Back from another view)", () => {
    act(() => root.render(createElement(Harness, { botId: "a" })));
    swipe([[300, 200], [260, 202], [200, 204], [150, 205]]);
    expect(select).toHaveBeenCalledWith("b");
    select.mockClear();

    act(() => root.render(createElement(Harness, { botId: "a", showStage: false })));
    act(() => root.render(createElement(Harness, { botId: "a", showStage: true })));

    swipe([[300, 200], [260, 202], [200, 204], [150, 205]]);
    expect(select).toHaveBeenCalledWith("b");
  });
});

describe("useDrawerSwipe", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let close: ReturnType<typeof vi.fn<() => void>>;
  let vibrate: ReturnType<typeof vi.fn>;

  function Harness({ open, side }: { open: boolean; side: "left" | "right" }) {
    const shell = useDrawerSwipe(open, side, close);
    return createElement(
      "div",
      { ref: shell },
      createElement("div", { id: "scrim", "data-phone-drawer-scrim": "" }),
      createElement("aside", { id: "drawer", "data-phone-drawer": "" }, createElement("p", { id: "row" }, "chat")),
      createElement("p", { id: "chat" }, "transcript"),
    );
  }

  function render(open: boolean, side: "left" | "right" = "left") {
    act(() => root.render(createElement(Harness, { open, side })));
  }

  function touch(target: string, type: string, x: number, y: number, timeStamp: number) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    document.querySelector(target)!.dispatchEvent(event);
    return event;
  }

  function swipe(target: string, points: [number, number][]) {
    points.forEach(([x, y], index) => touch(target, index === 0 ? "touchstart" : "touchmove", x, y, index * 16));
    return touch(target, "touchend", 0, 0, points.length * 16);
  }

  const drawer = () => document.querySelector<HTMLElement>("#drawer")!;

  beforeEach(() => {
    setWidth(400);
    close = vi.fn<() => void>();
    vibrate = vi.fn();
    Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    setWidth(1024);
    vi.restoreAllMocks();
  });

  it("closes a left drawer on a long left drag, with a haptic, and swallows the click", () => {
    render(true);
    const end = swipe("#row", [[300, 200], [280, 201], [220, 202], [150, 203]]);
    expect(close).toHaveBeenCalledOnce();
    expect(vibrate).toHaveBeenCalledWith(10);
    expect(end.defaultPrevented).toBe(true);
  });

  it("closes a right drawer on a long right drag from the scrim", () => {
    render(true, "right");
    swipe("#scrim", [[100, 200], [120, 200], [180, 200], [250, 200]]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("springs back from a short slow drag and follows the finger meanwhile", () => {
    render(true);
    touch("#row", "touchstart", 300, 200, 0);
    touch("#row", "touchmove", 285, 200, 100);
    touch("#row", "touchmove", 270, 200, 200);
    expect(drawer().style.translate).toBe("-30px");
    touch("#row", "touchend", 0, 0, 300);
    expect(close).not.toHaveBeenCalled();
    expect(drawer().style.translate).toBe("0px");
  });

  it("springs back from a flick the finger held still before lifting, and closes on a quick flick", () => {
    render(true);
    [[300, 200], [280, 200], [260, 200], [240, 200]].forEach(([x, y], index) => touch("#row", index ? "touchmove" : "touchstart", x!, y!, index * 16));
    touch("#row", "touchend", 0, 0, 548);
    expect(close).not.toHaveBeenCalled();
    expect(drawer().style.translate).toBe("0px");
    [[300, 200], [280, 200], [260, 200], [240, 200]].forEach(([x, y], index) => touch("#row", index ? "touchmove" : "touchstart", x!, y!, 1000 + index * 16));
    touch("#row", "touchend", 0, 0, 1064);
    expect(close).toHaveBeenCalledOnce();
  });

  it("ignores a drag toward the open side and a vertical scroll", () => {
    render(true);
    swipe("#row", [[100, 200], [120, 200], [180, 200], [250, 200]]);
    swipe("#row", [[300, 200], [298, 240], [200, 260], [120, 270]]);
    expect(close).not.toHaveBeenCalled();
  });

  it("leaves a tap alone", () => {
    render(true);
    const end = swipe("#row", [[300, 200]]);
    expect(end.defaultPrevented).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it("does nothing while closed, outside the drawer, or on desktop widths", () => {
    render(false);
    swipe("#row", [[300, 200], [280, 201], [220, 202], [150, 203]]);
    render(true);
    swipe("#chat", [[300, 200], [280, 201], [220, 202], [150, 203]]);
    setWidth(1200);
    swipe("#row", [[300, 200], [280, 201], [220, 202], [150, 203]]);
    expect(close).not.toHaveBeenCalled();
  });

  it("closes without following the finger under reduced motion", () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === "(prefers-reduced-motion: reduce)" || matchMedia(query).matches,
    }));
    render(true);
    touch("#row", "touchstart", 300, 200, 0);
    touch("#row", "touchmove", 220, 201, 16);
    touch("#row", "touchmove", 150, 202, 32);
    expect(drawer().style.translate).toBe("");
    touch("#row", "touchend", 0, 0, 48);
    expect(close).toHaveBeenCalledOnce();
    expect(drawer().style.translate).toBe("");
  });

  it("clears its inline styles once the drawer closes", () => {
    render(true);
    swipe("#row", [[300, 200], [280, 201], [220, 202], [150, 203]]);
    expect(drawer().style.translate).toBe("-100%");
    render(false);
    expect(drawer().style.translate).toBe("");
    expect(document.querySelector<HTMLElement>("#scrim")!.style.opacity).toBe("");
  });

  it("wires the App drawer, scrim and sidebar side", () => {
    const app = readFileSync(join(here, "../App.tsx"), "utf8");
    expect(app).toContain('useDrawerSwipe(drawerOpen && !sidebarOverlay, sidebarOnRight ? "right" : "left", closeDrawer)');
    expect(app).toContain('<div ref={drawerShellRef} className="relative flex min-h-0 flex-1" data-menu-shell="">');
    expect(app).toContain("data-phone-drawer-scrim");
    const sidebar = readFileSync(join(here, "../components/Sidebar.tsx"), "utf8");
    expect(sidebar).toMatch(/aria-label=\{t\("chrome\.navAria"\)\}\r?\n\s+data-phone-drawer\r?\n/);
  });

  it("stays off while a sidebar menu is open and restores focus to the menu button like the Sidebar's own close", () => {
    const app = readFileSync(join(here, "../App.tsx"), "utf8");
    expect(app).toMatch(/const closeDrawer = \(\) => \{\r?\n\s+setDrawerOpen\(false\);\r?\n\s+menuButtonRef\.current\?\.focus\(\);\r?\n\s+\};/);
    expect(app).toMatch(/latestSidebar\.current = \{\r?\n\s+closeDrawer,/);
    expect(app).toContain("onClose: () => latestSidebar.current.closeDrawer(),");
    expect(app).toMatch(/<Sidebar\r?\n[^/]*\{\.\.\.sidebarHandlers\}/);
    expect(app).toContain("useDrawerSwipe(drawerOpen && !sidebarOverlay,");
  });
});

describe("useSheetSwipe up", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let close: ReturnType<typeof vi.fn<() => void>>;

  function Harness() {
    const sheet = useRef<HTMLDivElement>(null);
    useSheetSwipe(sheet, true, close, true);
    return createElement("div", { ref: sheet, id: "sheet" },
      createElement("p", { id: "head" }, "Claude"),
      createElement("div", { id: "list", style: { overflowY: "auto" } }, createElement("p", { id: "row" }, "account")));
  }

  function touch(target: string, type: string, y: number, timeStamp: number) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    document.querySelector(target)!.dispatchEvent(event);
    return event;
  }

  function swipe(target: string, ys: number[]) {
    ys.forEach((y, index) => touch(target, index === 0 ? "touchstart" : "touchmove", y, index * 16));
    return touch(target, "touchend", 0, ys.length * 16);
  }

  const sheet = () => document.querySelector<HTMLElement>("#sheet")!;
  const list = (scrollHeight: number, scrollTop = 0) => {
    const node = document.querySelector<HTMLElement>("#list")!;
    Object.defineProperty(node, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(node, "scrollHeight", { configurable: true, value: scrollHeight });
    node.scrollTop = scrollTop;
  };

  beforeEach(() => {
    close = vi.fn<() => void>();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(createElement(Harness)));
    Object.defineProperty(sheet(), "offsetHeight", { configurable: true, value: 400 });
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("closes on a long upward drag from the header and swallows the click", async () => {
    const end = swipe("#head", [500, 490, 420, 340]);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(end.defaultPrevented).toBe(true);
  });

  it("follows the finger up and springs back from a short slow drag", () => {
    touch("#head", "touchstart", 500, 0);
    touch("#head", "touchmove", 485, 100);
    touch("#head", "touchmove", 470, 200);
    expect(sheet().style.translate).toBe("0 -30px");
    touch("#head", "touchend", 0, 300);
    expect(close).not.toHaveBeenCalled();
    expect(sheet().style.translate).toBe("0 0");
  });

  it("leaves a downward drag alone", () => {
    const end = swipe("#head", [300, 320, 380, 460]);
    expect(close).not.toHaveBeenCalled();
    expect(sheet().style.translate).toBe("");
    expect(end.defaultPrevented).toBe(false);
  });

  it("lets a list that can still scroll down scroll, and dismisses from its end", async () => {
    list(600, 100);
    swipe("#row", [500, 490, 420, 340]);
    expect(sheet().style.translate).toBe("");
    list(600, 400);
    swipe("#row", [500, 490, 420, 340]);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });

  it("closes without following the finger under reduced motion", () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ ...matchMedia(query), matches: query === "(prefers-reduced-motion: reduce)" || matchMedia(query).matches }));
    touch("#head", "touchstart", 500, 0);
    touch("#head", "touchmove", 480, 16);
    touch("#head", "touchmove", 340, 32);
    expect(sheet().style.translate).toBe("");
    touch("#head", "touchend", 0, 48);
    expect(close).toHaveBeenCalledOnce();
  });
});
