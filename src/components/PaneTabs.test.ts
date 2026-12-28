// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, useRef, type CSSProperties } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useI18n } from "@/lib/i18n";
import { PANE_WIDTH_KEY, usePaneWidth } from "@/lib/pane-width";
import { closeShow, paneTabs, showCheck, showMap, showMedia, showTimeline, showWorkers, usePaneTabs, type PaneTool } from "@/lib/show-pane";
import { PaneEdge } from "./PaneEdge";
import { PaneTabs, PaneToolMenu, railKeyDown, TOOL_ICON, TOOL_LABEL, type TabView } from "./PaneTabs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function Strip({ threadId, onSay, rail = false, onOpen = () => {} }: { threadId: string; onSay: (said: string) => void; rail?: boolean; onOpen?: () => void }) {
  const { t } = useI18n();
  const row = useRef<HTMLDivElement>(null);
  const tabs = usePaneTabs(threadId).filter((entry): entry is PaneTool => typeof entry === "string").map((entry): TabView => ({ key: entry, entry, name: t(TOOL_LABEL[entry]), icon: TOOL_ICON[entry] }));
  return createElement("div", { ref: row, role: "tablist", onKeyDown: rail ? railKeyDown : undefined }, createElement(PaneTabs, { row, threadId, tabs, active: tabs[0]?.key ?? null, rail, onOpen, onClose() {}, onSay }));
}

function Edge() {
  const pane = useRef<HTMLElement>(null);
  const [width, setWidth] = usePaneWidth();
  return createElement("aside", { ref: pane, style: { "--pane-width": width ? `${width}px` : undefined } as CSSProperties }, createElement(PaneEdge, { pane, width, onWidth: setWidth }));
}

function Dock({ edge }: { edge: boolean }) {
  const pane = useRef<HTMLElement>(null);
  const [width, setWidth] = usePaneWidth();
  return createElement("aside", { ref: pane, style: { "--pane-width": width ? `${width}px` : undefined } as CSSProperties }, edge && createElement(PaneEdge, { pane, width, onWidth: setWidth }));
}

const tabs = () => [...host.querySelectorAll<HTMLElement>("[data-pane-tab]")];
const label = (key: string) => host.querySelector(`[data-pane-tab="${key}"] [role="tab"]`)!;
const point = (el: Element, type: string, clientX: number) => act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX })); });
const press = (el: EventTarget, key: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

// happy-dom has no layout, so each tab gets a 100 px box by hand, and the row the width it scrolls in.
const layOut = (scrollLeft: number, clientWidth: number) => {
  tabs().forEach((tab, i) => Object.defineProperties(tab, { offsetLeft: { configurable: true, value: i * 100 }, offsetWidth: { configurable: true, value: 100 } }));
  Object.defineProperties(host.querySelector("[role=tablist]")!, { scrollLeft: { configurable: true, value: scrollLeft }, clientWidth: { configurable: true, value: clientWidth } });
};

async function liftMedia(threadId: string, onSay: (said: string) => void) {
  await act(async () => { showMedia(threadId); showMap(threadId); showTimeline(threadId); });
  await act(async () => root.render(createElement(Strip, { threadId, onSay })));
  layOut(0, 300);
  await point(label("media"), "pointerdown", 50);
  await point(label("media"), "pointermove", 200);
  expect(document.querySelector("[data-ghost]")).not.toBeNull();
  expect(tabs().map((tab) => tab.style.translate)).toEqual(["", "-100px 0", ""]);
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); act(() => closeShow()); host.remove(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("Esc cancels a tab drag and puts every tab back where it was", async () => {
  const said = vi.fn();
  await liftMedia("t1", said);
  await press(window, "Escape");
  expect(document.querySelector("[data-ghost]")).toBeNull();
  expect(tabs().map((tab) => [tab.style.translate, tab.style.transition, tab.hasAttribute("data-slot")])).toEqual([["", "", false], ["", "", false], ["", "", false]]);
  expect(document.documentElement.hasAttribute("data-pane-dragging")).toBe(false);
  await point(label("media"), "pointerup", 200);
  expect(paneTabs("t1")).toEqual(["media", "map", "timeline"]);
  expect(said).not.toHaveBeenCalled();
});

it("a released drag moves the tab past the neighbour it crossed", async () => {
  const said = vi.fn();
  await liftMedia("t2", said);
  await point(label("media"), "pointerup", 200);
  expect(document.querySelector("[data-ghost]")).toBeNull();
  expect(paneTabs("t2")).toEqual(["map", "media", "timeline"]);
  expect(tabs().map((tab) => tab.dataset.paneTab)).toEqual(["map", "media", "timeline"]);
  expect(said).toHaveBeenCalledWith("Media moved to position 2 of 3");
});

it.each([[-1000, -108], [1000, 8]])("a dragged tab in a row that scrolls stays inside the strip you can see (to %i)", async (to, end) => {
  const threadId = `t5${to}`;
  await act(async () => { showWorkers(threadId); showMedia(threadId); showCheck(threadId); showMap(threadId); showTimeline(threadId); });
  await act(async () => root.render(createElement(Strip, { threadId, onSay() {} })));
  // 500 px of tabs scrolled 200 px into a 200 px strip: Map, at 300, is the last one in view.
  layOut(200, 200);
  await point(label("map"), "pointerdown", 350);
  await point(label("map"), "pointermove", 350 + to);
  const x = parseFloat(document.querySelector<HTMLElement>("[data-ghost]")!.style.translate);
  expect(Math.abs(x)).toBeLessThanOrEqual(Math.abs(end));
  expect(Math.abs(x)).toBeGreaterThan(Math.abs(end) - 8);
  await point(label("map"), "pointerup", 350 + to);
});

it("a dragged phone tab's neighbour makes way by the tab and the space after it", async () => {
  await act(async () => { showMedia("t7"); showMap("t7"); showTimeline("t7"); });
  await act(async () => root.render(createElement(Strip, { threadId: "t7", onSay() {} })));
  layOut(0, 312);
  tabs().forEach((tab, i) => Object.defineProperty(tab, "offsetLeft", { configurable: true, value: i * 104 }));
  await point(label("media"), "pointerdown", 50);
  await point(label("media"), "pointermove", 200);
  expect(tabs().map((tab) => tab.style.translate)).toEqual(["", "-104px 0", ""]);
  await point(label("media"), "pointerup", 200);
  expect(paneTabs("t7")).toEqual(["map", "media", "timeline"]);
});

// The rail stacks 34 px tabs 4 px apart in a column the height it scrolls in.
const layDown = (clientHeight: number) => {
  tabs().forEach((tab, i) => Object.defineProperties(tab, { offsetTop: { configurable: true, value: i * 38 }, offsetHeight: { configurable: true, value: 34 } }));
  Object.defineProperties(host.querySelector("[role=tablist]")!, { scrollTop: { configurable: true, value: 0 }, clientHeight: { configurable: true, value: clientHeight } });
};
const pointY = (el: Element, type: string, clientY: number) => act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientY })); });

it("a released drag down the rail moves the tab past the neighbour it crossed, and the one it passed makes way by its height and the gap", async () => {
  const said = vi.fn();
  await act(async () => { showMedia("rail-drag"); showMap("rail-drag"); showTimeline("rail-drag"); });
  await act(async () => root.render(createElement(Strip, { threadId: "rail-drag", onSay: said, rail: true })));
  layDown(300);
  await pointY(label("media"), "pointerdown", 17);
  await pointY(label("media"), "pointermove", 70);
  expect(document.querySelector("[data-ghost]")).not.toBeNull();
  expect(tabs().map((tab) => tab.style.translate)).toEqual(["", "0 -38px", ""]);
  await pointY(label("media"), "pointerup", 70);
  expect(document.querySelector("[data-ghost]")).toBeNull();
  expect(paneTabs("rail-drag")).toEqual(["map", "media", "timeline"]);
  expect(said).toHaveBeenCalledWith("Media moved to position 2 of 3");
});

it("Up and Down walk the rail's tabs and wrap, Home and End jump to its ends, and walking opens none", async () => {
  const onOpen = vi.fn();
  await act(async () => { showMedia("rail-keys"); showMap("rail-keys"); showTimeline("rail-keys"); });
  await act(async () => root.render(createElement(Strip, { threadId: "rail-keys", onSay() {}, rail: true, onOpen })));
  const focused = () => document.activeElement?.closest("[data-pane-tab]")?.getAttribute("data-pane-tab");
  await act(async () => host.querySelector<HTMLElement>('[data-pane-tab="media"] [role="tab"]')!.focus());
  for (const [key, to] of [["ArrowDown", "map"], ["ArrowDown", "timeline"], ["ArrowDown", "media"], ["ArrowUp", "timeline"], ["Home", "media"], ["End", "timeline"]] as const) {
    await press(document.activeElement!, key);
    expect(focused(), key).toBe(to);
  }
  expect(onOpen).not.toHaveBeenCalled();
});

it("Alt+Shift+Down and Up move a rail tab one place, and Left and Right leave it", async () => {
  await act(async () => { showMedia("rail-nudge"); showMap("rail-nudge"); showTimeline("rail-nudge"); });
  await act(async () => root.render(createElement(Strip, { threadId: "rail-nudge", onSay() {}, rail: true })));
  const nudge = (key: string) => act(async () => { label("media").dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, shiftKey: true, bubbles: true, cancelable: true })); });
  await nudge("ArrowDown");
  expect(paneTabs("rail-nudge")).toEqual(["map", "media", "timeline"]);
  await nudge("ArrowUp");
  expect(paneTabs("rail-nudge")).toEqual(["media", "map", "timeline"]);
  await nudge("ArrowRight");
  expect(paneTabs("rail-nudge")).toEqual(["media", "map", "timeline"]);
});

it("a held finger lifts a tab, drags it past its neighbour and drops it there, while a swipe still scrolls the row", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const said = vi.fn();
  await act(async () => { showMedia("t6"); showMap("t6"); showTimeline("t6"); });
  await act(async () => root.render(createElement(Strip, { threadId: "t6", onSay: said })));
  layOut(0, 300);
  const touch = (el: Element, type: string, clientX: number, clientY = 10, pointerId = 2) => act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId, pointerType: "touch", clientX, clientY })); });
  const swipe = () => { const event = new TouchEvent("touchmove", { bubbles: true, cancelable: true }); label("media").dispatchEvent(event); return event.defaultPrevented; };
  // A swipe that leaves before the hold is a scroll: nothing lifts, and the row keeps its touchmoves.
  await touch(label("media"), "pointerdown", 50);
  await touch(label("media"), "pointermove", 70);
  await act(async () => { vi.advanceTimersByTime(500); });
  expect(document.querySelector("[data-ghost]")).toBeNull();
  expect(swipe()).toBe(false);
  await touch(label("media"), "pointercancel", 70);
  // A finger held still lifts the tab, which then takes the row's touchmoves for itself.
  await touch(label("media"), "pointerdown", 50);
  await touch(label("media"), "pointermove", 53, 13);
  await act(async () => { vi.advanceTimersByTime(399); });
  expect(document.querySelector("[data-ghost]")).toBeNull();
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(document.querySelector("[data-ghost]")).not.toBeNull();
  expect(swipe()).toBe(true);
  await touch(label("media"), "pointermove", 200);
  expect(tabs().map((tab) => tab.style.translate)).toEqual(["", "-100px 0", ""]);
  await touch(label("media"), "pointerup", 200);
  expect(document.querySelector("[data-ghost]")).toBeNull();
  expect(paneTabs("t6")).toEqual(["map", "media", "timeline"]);
  expect(said).toHaveBeenCalledWith("Media moved to position 2 of 3");
  // A second finger on another tab puts the held one back and starts nothing.
  await touch(label("media"), "pointerdown", 150);
  await act(async () => { vi.advanceTimersByTime(400); });
  await touch(label("timeline"), "pointerdown", 250, 10, 3);
  await act(async () => { vi.advanceTimersByTime(400); });
  expect(document.querySelector("[data-ghost]")).toBeNull();
  expect(tabs().some((tab) => tab.hasAttribute("data-slot"))).toBe(false);
  expect(document.documentElement.hasAttribute("data-pane-dragging")).toBe(false);
  await touch(label("media"), "pointerup", 150);
  await touch(label("timeline"), "pointerup", 250, 10, 3);
  expect(paneTabs("t6")).toEqual(["map", "media", "timeline"]);
  vi.useRealTimers();
});

it("Esc cancels an edge resize, the arrow keys step the width and a double-click resets it", async () => {
  vi.stubGlobal("innerWidth", 1440);
  localStorage.setItem(PANE_WIDTH_KEY, "520");
  await act(async () => root.render(createElement(Edge)));
  const aside = host.querySelector("aside")!;
  const width = () => aside.style.getPropertyValue("--pane-width");
  aside.getBoundingClientRect = () => ({ width: parseFloat(width()) || 500 }) as DOMRect;
  const edge = host.querySelector<HTMLElement>("[data-pane-edge]")!;
  const kept = vi.spyOn(localStorage, "setItem");
  await point(edge, "pointerdown", 1000);
  await point(edge, "pointermove", 900);
  await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
  expect(width()).toBe("620px");
  await press(window, "Escape");
  expect(width()).toBe("520px");
  expect(edge.hasAttribute("data-drag")).toBe(false);
  expect(kept).not.toHaveBeenCalled();
  expect(localStorage.getItem(PANE_WIDTH_KEY)).toBe("520");
  await press(edge, "ArrowLeft");
  expect([width(), localStorage.getItem(PANE_WIDTH_KEY)]).toEqual(["544px", "544"]);
  await press(edge, "ArrowRight");
  expect([width(), localStorage.getItem(PANE_WIDTH_KEY)]).toEqual(["520px", "520"]);
  await act(async () => { edge.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect([width(), localStorage.getItem(PANE_WIDTH_KEY)]).toEqual(["", null]);
});

it.each(["click", "ArrowLeft"])("a %s that cannot move the edge keeps the width for a wider window", async (action) => {
  vi.stubGlobal("innerWidth", 1010);
  localStorage.setItem(PANE_WIDTH_KEY, "840");
  await act(async () => root.render(createElement(Edge)));
  const aside = host.querySelector("aside")!;
  aside.getBoundingClientRect = () => ({ width: 590 }) as DOMRect;
  const edge = host.querySelector<HTMLElement>("[data-pane-edge]")!;
  if (action === "click") {
    await point(edge, "pointerdown", 420);
    await point(edge, "pointerup", 420);
  } else await press(edge, action);
  expect(localStorage.getItem(PANE_WIDTH_KEY)).toBe("840");
});

it("shows one resize on every pane that shares the width", async () => {
  vi.stubGlobal("innerWidth", 1440);
  localStorage.setItem(PANE_WIDTH_KEY, "520");
  await act(async () => root.render(createElement("div", null, createElement(Edge), createElement(Edge))));
  const [first, second] = host.querySelectorAll("aside");
  first.getBoundingClientRect = () => ({ width: 520 }) as DOMRect;
  await press(first.querySelector("[data-pane-edge]")!, "ArrowLeft");
  expect([first, second].map((aside) => aside.style.getPropertyValue("--pane-width"))).toEqual(["544px", "544px"]);
});

it("an edge that goes away mid-drag leaves the pane at its latest width", async () => {
  vi.stubGlobal("innerWidth", 1440);
  localStorage.setItem(PANE_WIDTH_KEY, "520");
  await act(async () => root.render(createElement(Dock, { edge: true })));
  const aside = host.querySelector("aside")!;
  const width = () => aside.style.getPropertyValue("--pane-width");
  aside.getBoundingClientRect = () => ({ width: parseFloat(width()) || 500 }) as DOMRect;
  await press(host.querySelector("[data-pane-edge]")!, "ArrowLeft");
  await point(host.querySelector("[data-pane-edge]")!, "pointerdown", 1000);
  await point(host.querySelector("[data-pane-edge]")!, "pointermove", 900);
  await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
  expect(width()).toBe("644px");
  await act(async () => root.render(createElement(Dock, { edge: false })));
  expect(width()).toBe("544px");
});

it("keeps a resize when the width cannot be saved", async () => {
  vi.stubGlobal("innerWidth", 1440);
  localStorage.setItem(PANE_WIDTH_KEY, "520");
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
  await act(async () => root.render(createElement("div", null, createElement(Edge), createElement(Edge))));
  const [first, second] = host.querySelectorAll("aside");
  first.getBoundingClientRect = () => ({ width: 520 }) as DOMRect;
  await press(first.querySelector("[data-pane-edge]")!, "ArrowLeft");
  expect([first, second].map((aside) => aside.style.getPropertyValue("--pane-width"))).toEqual(["544px", "544px"]);
});

it("opens the + menu above the phone sheet", async () => {
  const sheet = Number(readFileSync("src/components/ShowPane.css", "utf8").match(/\.verify-watch\.show-pane \{[^}]*z-index: (\d+)/)![1]);
  await act(async () => root.render(createElement(PaneToolMenu, { rows: [{ tool: "media" }], onPick() {} })));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-add]")!.click());
  const menu = document.querySelector("[data-pane-tools-menu]")!;
  expect(Number(menu.className.match(/\bz-\[?(\d+)\]?/)![1])).toBeGreaterThan(sheet);
});

it("lets Back close the + menu without closing the pane", async () => {
  const layers: WindowEventMap["orbit:back-layer"][] = [];
  const record = (event: WindowEventMap["orbit:back-layer"]) => layers.push(event);
  window.addEventListener("orbit:back-layer", record);
  try {
    await act(async () => root.render(createElement(PaneToolMenu, { rows: [{ tool: "media" }], onPick() {} })));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-add]")!.click());
    const layer = layers.at(-1)?.detail;
    expect(layer?.close).toBeTypeOf("function");
    await act(async () => layer!.close!());
    expect(document.querySelector("[data-pane-tools-menu]")).toBeNull();
    expect(document.activeElement).toBe(host.querySelector("[data-pane-add]"));
  } finally {
    window.removeEventListener("orbit:back-layer", record);
  }
});

it("leaves keyboard shortcuts out of the + menu on a touch screen", async () => {
  await act(async () => root.render(createElement(PaneToolMenu, { rows: [{ tool: "workers" }, { tool: "terminal" }], onPick() {} })));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-add]")!.click());
  const chips = [...document.querySelectorAll("[data-pane-tools-menu] kbd")];
  expect(chips).toHaveLength(2);
  for (const chip of chips) expect(chip.className).toContain("pointer-coarse:hidden");
});

it.each([["MacIntel", "Option+W"], ["Win32", "Alt+W"]])("names a tool's keys in the + menu as %s does", async (platform, keys) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  await act(async () => root.render(createElement(PaneToolMenu, { rows: [{ tool: "workers" }], onPick() {} })));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-add]")!.click());
  expect(document.querySelector("[data-pane-tools-menu] kbd")?.textContent).toBe(keys);
});
