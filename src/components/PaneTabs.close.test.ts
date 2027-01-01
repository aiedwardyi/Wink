// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { VerifyCardData } from "../../shared/live-verify";
import { cn } from "@/lib/cn";
import { applyLocale, I18nProvider, useI18n, type LocalePreference, type Translate } from "@/lib/i18n";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { closeShow, closeTab, onTab, PANE_TAB_KEY, PANE_TABS_KEY, paneTabs, showGroupTab, showItem, showMap, showMedia, showTimeline, tabKey, useCheckThread, useFoldersThread, useMapThread, useMediaThread, useShowItem, useTerminalThread, useTimelineThread, useToolsThread, useWorkersThread, type ShowItem } from "@/lib/show-pane";
import { closeVerifyWatch, openVerifyWatch, useVerifyWatch } from "@/lib/verify-watch";
import { MENU_CLASS } from "./MessageMenu";
import { ShowPane } from "./ShowPane";
import { buildPeopleRoster, useShareWorkers, type WorkerSource } from "./WorkerRows";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const THREAD = "t1";
const fakeT: Translate = (key) => key;
const source = { threadId: THREAD, messages: [], hasMore: false };
const card: VerifyCardData = { v: 1, runId: "run-1", owner: "bot", site: "app/index.html", status: "completed", mode: "auto", decisionNonce: "n", offeredAt: Date.now(), startedAt: Date.now(), live: true, replay: [] };
const file = (name: string, kind: ShowItem["kind"] = "image"): ShowItem => ({ threadId: THREAD, path: `C:\\w\\${name}`, kind });
const rosterRoom = { bots: [], people: [], host: "", me: { id: "host", host: true }, working: [] };
const readCrew = () => buildPeopleRoster({ name: "Crew", room: rosterRoom, directory: [], instances: [], t: fakeT });
const groupCrew: WorkerSource = {
  name: "Crew",
  runs: [],
  jobs: { read: () => ({ lines: [], bots: [], people: [], host: "", me: { id: "host", host: true }, working: [] }), onJump() {} },
  readRoster: readCrew,
};

let host: HTMLDivElement;
let root: Root;

function LivePane({ team, withCard = false }: { team?: WorkerSource; withCard?: boolean }) {
  useShareWorkers(THREAD, team);
  const item = useShowItem();
  const watch = useVerifyWatch();
  const media = useMediaThread() === THREAD;
  const check = useCheckThread() === THREAD;
  const map = useMapThread() === THREAD;
  const workers = useWorkersThread() === THREAD;
  const timeline = useTimelineThread() === THREAD;
  const folders = useFoldersThread() === THREAD;
  const terminal = useTerminalThread() === THREAD;
  const tools = useToolsThread() === THREAD;
  return createElement(ShowPane, {
    item: item?.threadId === THREAD ? item : undefined,
    watch: watch?.threadId === THREAD ? { card, threadId: THREAD, live: watch.live } : undefined,
    media,
    check,
    map,
    workers,
    timeline,
    folders,
    terminal,
    tools,
    card: withCard ? card : undefined,
    source,
    botId: "b1",
    hidden: false,
  });
}

const render = (opts: { team?: WorkerSource; withCard?: boolean } = {}) =>
  act(async () => root.render(createElement(Fragment, null, createElement(LivePane, opts))));
const tabEls = () => [...document.querySelectorAll<HTMLElement>("[data-pane-tab]")];
const tabNames = () => tabEls().map((el) => el.querySelector('[role="tab"]')?.textContent);
const tabByKey = (key: string) => document.querySelector<HTMLElement>(`[data-pane-tab="${CSS.escape(key)}"]`)!;
const tabByName = (name: string) => tabEls().find((el) => el.querySelector('[role="tab"]')?.textContent === name)!;
const selectedName = () => document.querySelector(':is([data-pane-tab], [data-pane-activity], [data-pane-people]) > [role="tab"][aria-selected="true"]')?.textContent ?? null;
const menuEl = () => document.querySelector<HTMLElement>('[data-context-action-menu][role="menu"]');
const menuRows = () => [...(menuEl()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
const contextMenu = (el: Element, x = 400, y = 120) =>
  act(async () => { el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 })); });
const auxClick = (el: Element, button = 1) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button }));
    el.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button }));
  });
const keyDown = (el: EventTarget, key: string, extra: KeyboardEventInit = {}) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })); });
const stored = () => JSON.parse(localStorage.getItem(PANE_TABS_KEY) ?? "{}")[THREAD];

async function seedFour() {
  await act(async () => {
    showItem(file("a.png"));
    showItem(file("b.txt", "text"));
    showMedia(THREAD);
    showTimeline(THREAD);
  });
}

beforeEach(() => {
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 206 })));
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  act(() => {
    closeShow();
    closeVerifyWatch();
    for (const tab of paneTabs(THREAD)) closeTab(THREAD, tabKey(tab), null);
  });
  host.remove();
  localStorage.clear();
  applyLocale("en");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("right-clicking a closable tab opens the shared menu with Close, Close others, Close all in English and Korean", async () => {
  let setLanguage!: (next: LocalePreference) => void;
  const Language = () => { setLanguage = useI18n().setPreference; return null; };
  await seedFour();
  await act(async () => root.render(createElement(I18nProvider, null, createElement(Language), createElement(LivePane))));
  await contextMenu(tabByName("a.png"));
  const menu = menuEl();
  expect(menu).not.toBeNull();
  for (const token of cn(MENU_CLASS, "z-[60]").split(" ")) expect(menu!.className).toContain(token);
  const rows = menuRows();
  expect(rows.map((row) => row.textContent?.trim())).toEqual(["Close", "Close others", "Close all"]);
  for (const row of rows) {
    for (const token of MENU_ITEM_HOVER.split(" ")) expect(row.className).toContain(token);
  }
  await act(async () => setLanguage("ko"));
  expect(menuRows().map((row) => row.textContent?.trim())).toEqual(["닫기", "다른 탭 닫기", "모든 탭 닫기"]);
});

it("right-clicking a tool tab (such as Timeline) opens the same menu, while built-in Activity and Members tabs never get it", async () => {
  await seedFour();
  await render({ team: groupCrew });
  const activity = document.querySelector<HTMLElement>("[data-pane-activity]")!;
  const people = document.querySelector<HTMLElement>("[data-pane-people]")!;
  expect(activity).not.toBeNull();
  expect(people).not.toBeNull();
  await contextMenu(activity);
  expect(menuEl()).toBeNull();
  await contextMenu(people);
  expect(menuEl()).toBeNull();
  await contextMenu(tabByKey("timeline"));
  expect(menuRows().map((row) => row.textContent?.trim())).toEqual(["Close", "Close others", "Close all"]);
});

it("Close closes that tab like its X, follows neighbor selection, and persists to storage", async () => {
  await seedFour();
  await act(async () => showItem(file("b.txt", "text")));
  await render();
  expect(selectedName()).toBe("b.txt");
  await contextMenu(tabByName("b.txt"));
  await act(async () => menuRows()[0]!.click());
  expect(menuEl()).toBeNull();
  expect(tabNames()).toEqual(["a.png", "Media", "Timeline"]);
  expect(selectedName()).toBe("Media");
  expect(stored()).toEqual([file("a.png"), "media", "timeline"]);

  await contextMenu(tabByName("a.png"));
  await act(async () => menuRows()[0]!.click());
  expect(tabNames()).toEqual(["Media", "Timeline"]);
  expect(selectedName()).toBe("Media");
  expect(stored()).toEqual(["media", "timeline"]);
});

it("Close others closes every other closable tab, keeps the clicked tab open and selected, leaves built-in tabs alone, and persists across restart", async () => {
  await seedFour();
  await act(async () => showGroupTab(THREAD, "people"));
  await render({ team: groupCrew });
  expect(selectedName()).toBe("Members");

  await contextMenu(tabByName("b.txt"));
  await act(async () => menuRows()[1]!.click());
  expect(menuEl()).toBeNull();
  expect(tabNames()).toEqual(["b.txt"]);
  expect(selectedName()).toBe("b.txt");
  expect(document.querySelector("[data-pane-activity]")).not.toBeNull();
  expect(document.querySelector("[data-pane-people]")).not.toBeNull();
  expect(stored()).toEqual([file("b.txt", "text")]);
  expect(JSON.parse(localStorage.getItem(PANE_TAB_KEY) ?? "{}")[THREAD]).toEqual(file("b.txt", "text"));

  vi.resetModules();
  const restarted = await import("@/lib/show-pane");
  expect(restarted.paneTabs(THREAD)).toEqual([file("b.txt", "text")]);
});

it("Close others on a non-check tab closes an open checker watch too", async () => {
  await act(async () => {
    showItem(file("a.png"));
    openVerifyWatch({ threadId: THREAD, owner: "bot", live: false });
  });
  await render({ withCard: true });
  expect(tabNames()).toEqual(["a.png", "Check"]);
  expect(selectedName()).toBe("Check");

  await contextMenu(tabByName("a.png"));
  await act(async () => menuRows()[1]!.click());
  expect(tabNames()).toEqual(["a.png"]);
  expect(selectedName()).toBe("a.png");
  expect(document.querySelector(".verify-watch-frame:not(.show-frame)")).toBeNull();
});

it("Close all closes every closable tab, hands an open pane to the tool list, keeps built-in tabs, and stays closed after restart", async () => {
  await seedFour();
  await render({ team: groupCrew });
  expect(selectedName()).toBe("Timeline");

  await contextMenu(tabByName("a.png"));
  await act(async () => menuRows()[2]!.click());
  expect(menuEl()).toBeNull();
  expect(tabNames()).toEqual([]);
  expect(document.querySelector("[data-pane-tools]")).not.toBeNull();
  expect(document.querySelector("[data-pane-activity]")).not.toBeNull();
  expect(document.querySelector("[data-pane-people]")).not.toBeNull();
  expect(stored()).toEqual([]);

  vi.resetModules();
  const restarted = await import("@/lib/show-pane");
  expect(restarted.paneTabs(THREAD)).toEqual([]);
});

it("Close all while a built-in group tab is selected keeps that built-in tab selected", async () => {
  await seedFour();
  await act(async () => showGroupTab(THREAD, "people"));
  await render({ team: groupCrew });
  expect(selectedName()).toBe("Members");

  await contextMenu(tabByName("a.png"));
  await act(async () => menuRows()[2]!.click());
  expect(tabNames()).toEqual([]);
  expect(selectedName()).toBe("Members");
  expect(stored()).toEqual([]);
});

it("middle click closes a closable tab like its X and updates storage, and does nothing on built-in tabs", async () => {
  await seedFour();
  await act(async () => showMap(THREAD));
  await render({ team: groupCrew });
  expect(selectedName()).toBe("Code");

  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 });
  await act(async () => { tabByName("Code").dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);

  await auxClick(tabByName("Code"));
  expect(tabNames()).toEqual(["a.png", "b.txt", "Media", "Timeline"]);
  expect(selectedName()).toBe("Timeline");
  expect(stored()).toEqual([file("a.png"), file("b.txt", "text"), "media", "timeline"]);

  await auxClick(tabByName("a.png"));
  expect(tabNames()).toEqual(["b.txt", "Media", "Timeline"]);
  expect(selectedName()).toBe("Timeline");
  expect(stored()).toEqual([file("b.txt", "text"), "media", "timeline"]);

  await auxClick(document.querySelector("[data-pane-activity]")!);
  await auxClick(document.querySelector("[data-pane-people]")!);
  expect(document.querySelector("[data-pane-activity]")).not.toBeNull();
  expect(document.querySelector("[data-pane-people]")).not.toBeNull();
  expect(tabNames()).toEqual(["b.txt", "Media", "Timeline"]);
});

it("keyboard navigation and dismiss match the shared right-click menus, and Esc closes only the menu", async () => {
  await seedFour();
  await render();
  await contextMenu(tabByName("b.txt"));
  const rows = menuRows();
  expect(document.activeElement).toBe(rows[0]);

  await keyDown(document.activeElement!, "ArrowDown");
  expect(document.activeElement).toBe(rows[1]);
  await keyDown(document.activeElement!, "End");
  expect(document.activeElement).toBe(rows[2]);
  await keyDown(document.activeElement!, "Home");
  expect(document.activeElement).toBe(rows[0]);
  await keyDown(document.activeElement!, "ArrowUp");
  expect(document.activeElement).toBe(rows[2]);

  await keyDown(document.activeElement!, "Escape");
  expect(menuEl()).toBeNull();
  expect(onTab(THREAD)).toBe("timeline");
  expect(document.activeElement).toBe(tabByName("b.txt").querySelector('[role="tab"]'));

  await contextMenu(tabByName("b.txt"));
  await keyDown(document.activeElement!, "ArrowDown");
  await keyDown(document.activeElement!, "Enter");
  expect(menuEl()).toBeNull();
  expect(tabNames()).toEqual(["b.txt"]);
  expect(selectedName()).toBe("b.txt");

  await contextMenu(tabByName("b.txt"));
  await act(async () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(menuEl()).toBeNull();
});

it("opens on desktop right-click and stays closed on touch-primary devices", async () => {
  await seedFour();
  await render();
  await contextMenu(tabByName("a.png"));
  expect(menuEl()).not.toBeNull();
  act(() => root.unmount());
  root = createRoot(host);
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("coarse") || query.includes("max-width"), addEventListener() {}, removeEventListener() {} })));
  await render();
  await contextMenu(tabByName("a.png"));
  expect(menuEl()).toBeNull();
});

it("a phone tab held and let go in place opens the menu without opening the tab, and Close others keeps just that tab", async () => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("coarse") || query.includes("max-width"), addEventListener() {}, removeEventListener() {} })));
  await seedFour();
  await render();
  const open = selectedName();
  expect(open).not.toBe("a.png");
  const tab = tabByName("a.png");
  const point = (type: string) => act(async () => { tab.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 2, pointerType: "touch", clientX: 50, clientY: 20 })); });
  // The browser clicks the tab after a touch ends, unless that touchend is stopped.
  const lift = async () => { await point("pointerup"); const end = new TouchEvent("touchend", { bubbles: true, cancelable: true }); await act(async () => { tab.dispatchEvent(end); }); return end.defaultPrevented; };
  await point("pointerdown");
  expect(await lift()).toBe(false);
  expect(menuEl()).toBeNull();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await point("pointerdown");
  await act(async () => { vi.advanceTimersByTime(400); });
  vi.useRealTimers();
  expect(await lift()).toBe(true);
  expect(menuRows().map((row) => row.textContent)).toEqual(["Close", "Close others", "Close all"]);
  expect(selectedName()).toBe(open);
  await act(async () => menuRows()[1]!.click());
  expect(tabNames()).toEqual(["a.png"]);
});

/** What one rule of the narrow window's tab row says. */
const narrow = (selector: string): Record<string, string | undefined> => {
  const sheet = readFileSync("src/components/ShowPane.css", "utf8").split("@media (max-width: 767px)")[1]!;
  const rule = sheet.split(`  ${selector} {`)[1]?.split("}")[0] ?? "";
  return Object.fromEntries(rule.split(";").map((each) => each.split(":").map((part) => part.trim())));
};
/** The four sides of a margin or an inset, in px. */
const sides = (value = "0") => {
  const [top = 0, right = top, bottom = top, left = right] = value.split(" ").map(parseFloat);
  return { top, right, bottom, left };
};

it("in a narrow window the x lights a small soft square, clear of the word and of the tab's line, in the middle of a finger's room", () => {
  const x = narrow(".show-pane-tab > .show-pane-tab-close");
  const margin = sides(x.margin);
  const room = sides(narrow(".show-pane-tab > .show-pane-tab-close::after").inset);
  const word = parseFloat(narrow('.show-pane-tab > [role="tab"] > span')["padding-right"]!);
  const tab = parseFloat(narrow(".show-pane-tab").height!);
  // The color fills the x's own box.
  expect([x.width, x.height]).toEqual(["20px", "20px"]);
  expect(parseFloat(x["border-radius"]!)).toBeGreaterThanOrEqual(4);
  // With the keyboard on it a 2px ring lies around it; the tab's line is 1px.
  expect(word + margin.left).toBeGreaterThan(2);
  expect(margin.right).toBeGreaterThan(2 + 1);
  // A finger has the room from the word's end to the tab's edge and down to its foot: 32 x 36 or more.
  expect([room.left, room.right, room.bottom]).toEqual([-word - margin.left, -margin.right, (20 - tab) / 2]);
  expect(20 - room.left - room.right).toBeGreaterThanOrEqual(32);
  expect(20 - room.top - room.bottom).toBeGreaterThanOrEqual(36);
});

it("with the keyboard on it the x is lit like the + beside it, and a tab that is not open makes room for it after its word", () => {
  const x = narrow(".show-pane-tab > .show-pane-tab-close");
  const lit = narrow(".show-pane-tab > .show-pane-tab-close:focus-visible");
  const plus = readFileSync("src/components/VerifyWatch.css", "utf8").match(/^\.verify-watch-icon:focus-visible \{ ([^}]*) \}/m)![1]!;
  expect(`background: ${lit.background}; color: ${lit.color};`).toBe(plus);
  expect(readFileSync("src/components/ShowPane.css", "utf8")).toContain(`.show-pane-tab-close:hover { ${plus} }`);
  const room = narrow(".show-pane-tab:not([data-selected]):has(> .show-pane-tab-close:focus-visible)");
  const { left, right } = sides(x.margin);
  expect(parseFloat(room["padding-right"]!)).toBe(parseFloat(x.width!) + left + right);
  // On top of the tab's own width: a word that gets narrower makes the row jump back to the open tab, away from the keyboard.
  expect(room["box-sizing"]).toBe("content-box");
  // The grown tab may end under the row's soft edge; what lies there counts as out of view, so the browser scrolls to it.
  const fade = readFileSync("src/components/ShowPane.tsx", "utf8").match(/const TAB_FADE = (\d+);/)![1]!;
  expect(narrow(".show-pane-tabs")["scroll-padding"]).toBe(`0 ${fade}px`);
});
