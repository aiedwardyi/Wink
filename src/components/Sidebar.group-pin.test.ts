import { setTestViewport } from "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import { forgetJoinedRoom, noteJoinedRoom } from "@/lib/joined-rooms";
import { SIDEBAR_COLLAPSED_KEY, SIDEBAR_COLLAPSED_SECTIONS_KEY, SIDEBAR_ORDER_KEY } from "@/lib/sidebar-preferences";
import { LONG_PRESS_MS } from "@/lib/use-touch-drag";
import { StoreProvider, useStore } from "@/state/store";

import { Sidebar } from "./Sidebar";

Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });

vi.mock("@/lib/updater", () => ({
  useUpdaterState: () => null,
  useManualCheck: () => ({ acknowledged: true, check: () => undefined }),
}));

class FakeEventSource {
  static current: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.current = this; }
}

const bot = (id: string, section = "Work", pinned = false) => ({
  id, threadId: `${id}-thread`, name: id, section, pinned, messages: [], modelSelection: { instanceId: "", model: "" },
});
const group = (id = "team", pinned = false, section = "Work") => ({
  id, threadId: `${id}-thread`, name: id, section, pinned, memberIds: ["regular"],
  defaultResponder: { kind: "everyone" }, bulletin: "", createdAt: 0, messages: [], unread: false,
});
let root: Root | null = null;

async function mount(groups = [group()], bots: Array<ReturnType<typeof bot> & { chiefOfStaff?: boolean }> = [bot("regular")], reject = false) {
  let serverGroups = groups;
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/bots?messages=200" || path === "/api/bots") return Response.json({ bots, groups: serverGroups });
    if (path === "/api/joined/rooms/r1/owner") {
      calls.push({ path, method: init!.method!, body: JSON.parse(String(init!.body)) });
      return Response.json({ ok: true });
    }
    if (init?.method === "PATCH") {
      const id = path.split("/").at(-1);
      const patch = JSON.parse(String(init.body));
      calls.push({ path, method: init.method, body: patch });
      if (reject) return Response.json({ error: "unavailable" }, { status: 503 });
      if (path.startsWith("/api/bots/")) {
        bots = bots.map((b) => b.id === id ? { ...b, ...patch } : b);
        return Response.json({ bot: bots.find((b) => b.id === id) });
      }
      serverGroups = serverGroups.map((g) => g.id === id ? { ...g, ...patch } : g);
      return new Response(JSON.stringify({ group: serverGroups.find((g) => g.id === id) }));
    }
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const host = document.body.appendChild(document.createElement("div"));
  let dispatch!: ReturnType<typeof useStore>["dispatch"];
  function TestSidebar() {
    dispatch = useStore().dispatch;
    return createElement(Sidebar, { open: true, onClose: () => undefined });
  }
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null,
    createElement(StoreProvider, null, createElement(TestSidebar)),
  )));
  await act(async () => FakeEventSource.current.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
  await vi.waitFor(() => expect(host.querySelector("[data-sidebar-row]")).not.toBeNull());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const row = (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"]`)!;
  const menu = async (id = "team", clientY = 40) => {
    await act(async () => row(id).querySelector("button, [role=button]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY })));
    return document.querySelector<HTMLElement>(":is([data-room-menu], [data-bot-menu]):not([data-closing])")!;
  };
  return { host, calls, row, menu, dispatch, serverBots: () => bots };
}

const flushTimers = () => act(async () => { await vi.runOnlyPendingTimersAsync(); });

async function clickMenu(menu: HTMLElement, label: string) {
  const button = [...menu.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
  await flushTimers();
  await vi.waitFor(() => expect(document.querySelector("[data-room-menu]")).toBeNull());
  expect(menu.isConnected).toBe(false);
}

const savedOrder = () => JSON.parse(localStorage.getItem(SIDEBAR_ORDER_KEY) ?? "{}").itemOrder;
const fireDrag = (target: Element, type: string, types: string[] = []) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types, getData: () => "", setData: () => undefined } });
  target.dispatchEvent(event);
};

const dragTo = async (source: Element, target: Element, types?: string[]) => {
  await act(async () => fireDrag(source, "dragstart"));
  await act(async () => fireDrag(target, "dragover", types));
  await act(async () => fireDrag(target, "drop", types));
};

const pinned = '[data-sidebar-priority-tier="pinned"]';

const touch = (target: Element, type: string, clientY = 100) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY }] });
  target.dispatchEvent(event);
};

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.replaceChildren();
  localStorage.clear();
  setTestViewport(1024, 768);
  persistPreference("en");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pinnedIds = (host: HTMLElement) => [...host.querySelectorAll(`${pinned} [data-sidebar-row]`)].map((r) => r.getAttribute("data-sidebar-row-id"));
const altArrow = (target: Element, key: "ArrowUp" | "ArrowDown") => act(async () => void target.querySelector("button, [role=button]")!
  .dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, altKey: true })));

it("keeps every owner action in the group's menu on both PCs, including the same Delete confirmation", async () => {
  const studio = { ...group("Studio"), hosted: { roomId: "home" } };
  const people = { ...group("Team"), name: studio.name, memberIds: [], hosted: { roomId: "team" } };
  const { menu, calls } = await mount([studio, people]);
  const me = { id: "seat", name: "Edward", host: true as const };
  const state = { roomName: "Studio", host: "Edward", me, people: [], removed: [] };
  const room = { roomId: "r1", me, status: "joined" as const, link: "live" as const, state };
  const labels = (el: HTMLElement) => [...el.querySelectorAll("button")].map((button) => button.textContent);
  const pick = (el: HTMLElement, label: string) => act(async () => [...el.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
  try {
    const here = labels(await menu("Studio"));
    const shortcuts = ["Members", "Copy"];
    expect(labels(await menu("Team")).filter((label) => !shortcuts.includes(label ?? ""))).toEqual(here);
    await act(async () => noteJoinedRoom({ ...room, state: { ...state, removed: undefined } }));
    const old = labels(await menu("joined:r1"));
    expect(old).not.toContain("Delete group");
    expect(old).not.toContain("Rename Studio");
    await act(async () => noteJoinedRoom(room));
    const other = await menu("joined:r1");
    expect(labels(other)).toEqual(expect.arrayContaining(here));
    await pick(other, "Rename Studio");
    const input = other.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Garden");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await flushTimers();
    await pick(await menu("joined:r1"), "Delete group");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("The group closes for everyone in it. This can't be undone.");
    expect(calls.map(({ body }) => body)).toEqual([{ name: "Garden" }]);
    await pick(dialog, "Delete");
    expect(calls.map(({ body }) => body)).toEqual([{ name: "Garden" }, { deleteGroup: true }]);
  } finally { await act(async () => forgetJoinedRoom("r1")); }
});

describe("the person's own pinned order", () => {
  const groups = () => [group("team", true), group("crew", true, "Other")];
  const bots = () => [bot("one", "Work", true), bot("regular"), bot("two", "Other", true)];
  const order = { "section:Work": ["group:team", "bot:regular", "bot:one"], "section:Other": ["group:crew", "bot:two"] };
  const save = (extra = {}) => localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({ sectionOrder: Object.keys(order), itemOrder: order, ...extra }));
  const reload = async (nextGroups = groups(), nextBots = bots()) => {
    await act(async () => root!.unmount());
    document.body.replaceChildren();
    vi.useRealTimers();
    return mount(nextGroups, nextBots);
  };

  it("starts in the order it had before and saves nothing by itself", async () => {
    save();
    const before = localStorage.getItem(SIDEBAR_ORDER_KEY);
    const { host } = await mount(groups(), bots());
    expect(pinnedIds(host)).toEqual(["team", "one", "crew", "two"]);
    expect(localStorage.getItem(SIDEBAR_ORDER_KEY)).toBe(before);
  });

  it("drags a group below a bot from another section and back up, and keeps it after a reload", async () => {
    save();
    const { host, row, calls } = await mount(groups(), bots());
    await dragTo(row("team"), row("two"));
    expect(pinnedIds(host)).toEqual(["one", "crew", "two", "team"]);
    await dragTo(row("two"), row("one"));
    expect(pinnedIds(host)).toEqual(["two", "one", "crew", "team"]);
    expect(calls).toEqual([]);
    const again = await reload();
    expect(pinnedIds(again.host)).toEqual(["two", "one", "crew", "team"]);
  });

  it("marks the edge the row will land on", async () => {
    const { host, row } = await mount(groups(), bots());
    const first = pinnedIds(host)[0]!;
    const last = pinnedIds(host).at(-1)!;
    await act(async () => fireDrag(row(first), "dragstart"));
    await act(async () => fireDrag(row(last), "dragover"));
    expect(row(last).querySelector(".-bottom-0\\.5")).not.toBeNull();
    await act(async () => fireDrag(row(first), "dragend"));
    await act(async () => fireDrag(row(last), "dragstart"));
    await act(async () => fireDrag(row(first), "dragover"));
    expect(row(first).querySelector(".-top-0\\.5")).not.toBeNull();
  });

  it("moves a pin one row at a time by keyboard through every section", async () => {
    save();
    const { host, row } = await mount(groups(), bots());
    for (const expected of [["one", "team", "crew", "two"], ["one", "crew", "team", "two"], ["one", "crew", "two", "team"], ["one", "crew", "two", "team"]]) {
      await altArrow(row("team"), "ArrowDown");
      expect(pinnedIds(host)).toEqual(expected);
    }
    await altArrow(row("team"), "ArrowUp");
    expect(pinnedIds(host)).toEqual(["one", "crew", "team", "two"]);
  });

  it("drops a held group below a bot from another section on the phone", async () => {
    setTestViewport(390, 844);
    save();
    const { host, row } = await mount(groups(), bots());
    vi.spyOn(host.querySelector("[data-sidebar-list]")!, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 0, 320, 600));
    vi.spyOn(row("two"), "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 200, 320, 50));
    const source = row("team");
    await act(async () => touch(source, "touchstart"));
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    await act(async () => touch(source, "touchmove", 220));
    await act(async () => touch(source, "touchend"));
    expect(pinnedIds(host)).toEqual(["one", "crew", "two", "team"]);
  });

  it("keeps the place of a renamed group and closes up after a removed bot and a group the person left", async () => {
    save({ pinnedOrder: ["bot:two", "group:team", "bot:one", "group:crew"] });
    const renamed = groups().map((each) => each.id === "team" ? { ...each, name: "New name" } : each);
    const { host } = await mount(renamed, bots());
    expect(pinnedIds(host)).toEqual(["two", "team", "one", "crew"]);
    const without = await reload(renamed.slice(0, 1), bots().slice(1));
    expect(pinnedIds(without.host)).toEqual(["two", "team"]);
    await dragTo(without.row("team"), without.row("two"));
    expect(pinnedIds(without.host)).toEqual(["team", "two"]);
  });

  it("puts an unpinned row back at its place in its section, whatever its place among the pins", async () => {
    save({ pinnedOrder: ["bot:two", "bot:one", "group:crew", "group:team"] });
    const { host, menu } = await mount(groups(), bots());
    await clickMenu(await menu("team"), "Unpin");
    expect(pinnedIds(host)).toEqual(["two", "one", "crew"]);
    expect([...host.querySelectorAll('[data-sidebar-section-id="section:Work"] [data-sidebar-row]')].map((r) => r.getAttribute("data-sidebar-row-id"))).toEqual(["team", "regular"]);
  });

  it.each(["drag", "menu"])("pins a row again by its section after it left the pins by %s", async (way) => {
    save({ pinnedOrder: ["bot:two", "group:crew", "bot:one", "group:team"] });
    const { host, row, menu } = await mount(groups(), bots());
    if (way === "drag") await dragTo(row("two"), row("regular"));
    else {
      await clickMenu(await menu("two"), "Move to section");
      await clickMenu(document.querySelector("[data-section-picker]")!, "Work");
    }
    expect(pinnedIds(host)).toEqual(["crew", "one", "team"]);
    await clickMenu(await menu("two"), "Pin to top");
    // By drag it sits between the group and the bot of its section, by menu after both.
    expect(pinnedIds(host)).toEqual(way === "drag" ? ["crew", "one", "team", "two"] : ["crew", "one", "two", "team"]);
  });

  it("leaves the pins alone when a section moves", async () => {
    save({ pinnedOrder: ["bot:two", "group:team", "bot:one", "group:crew"] });
    const { host } = await mount([...groups(), group("extra", false, "Other")], bots());
    const handle = host.querySelector('[data-sidebar-section-id="section:Other"] [data-sidebar-section-header]')!;
    await act(async () => void (handle.querySelector("[data-sidebar-section-handle]") ?? handle).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowUp", altKey: true })));
    expect(JSON.parse(localStorage.getItem(SIDEBAR_ORDER_KEY)!).sectionOrder.indexOf("section:Other")).toBeLessThan(JSON.parse(localStorage.getItem(SIDEBAR_ORDER_KEY)!).sectionOrder.indexOf("section:Work"));
    expect(pinnedIds(host)).toEqual(["two", "team", "one", "crew"]);
  });
});

describe("menus on a low screen", () => {
  // The browser's part: a menu is as high as its rows until its own limit stops it.
  const rowsHigh = (height: number) => vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return Math.min(height, Number.parseFloat(this.style.maxHeight) || height);
  });
  const topOf = (el: HTMLElement) => Number.parseFloat(el.style.top);

  it.each([
    ["regular", 780, 280, 291], ["regular", 390, 844, 480], ["team", 780, 200, 162], ["team", 780, 280, 330],
  ] as const)("keeps the menu of %s inside a %i x %i screen when its rows take %i px", async (id, width, height, rows) => {
    setTestViewport(width, height);
    rowsHigh(rows);
    const { menu } = await mount();
    const opened = await menu(id, height - 20);
    expect(topOf(opened)).toBeGreaterThanOrEqual(8);
    expect(topOf(opened) + opened.offsetHeight).toBeLessThanOrEqual(height);
    expect(opened.classList).toContain("overflow-y-auto");
  });

  it.each([["regular", 291, 520], ["team", 162, 660]] as const)("opens the menu of %s where it always did on a normal screen", async (id, rows, lowest) => {
    setTestViewport(1440, 900);
    rowsHigh(rows);
    const { menu } = await mount();
    expect(topOf(await menu(id, 205))).toBe(205);
    expect(topOf(await menu(id, 880))).toBe(lowest);
  });
});

describe("group pins in the sidebar", () => {
  it.each([
    ["en", false, "Pin to top"], ["en", true, "Unpin"], ["ko", false, "상단에 고정"], ["ko", true, "고정 해제"],
  ] as const)("shows %s pinned=%s as %s", async (locale, pinned, label) => {
    persistPreference(locale);
    const { menu } = await mount([group("team", pinned)]);
    expect((await menu()).querySelector("button")?.textContent).toBe(label);
  });

  it("PATCHes true and false without changing the saved section slot", async () => {
    localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({ sectionOrder: ["section:Work"], itemOrder: { "section:Work": ["bot:regular", "group:team", "bot:last"] } }));
    const { host, calls, menu } = await mount([group()], [bot("regular"), bot("last")]);
    const before = savedOrder();
    expect(host.querySelector(pinned)).toBeNull();
    await clickMenu(await menu(), "Pin to top");
    expect(calls).toContainEqual({ path: "/api/groups/team", method: "PATCH", body: { pinned: true } });
    expect(host.querySelector('[data-sidebar-priority-tier="pinned"] [data-sidebar-row-id="team"]')).not.toBeNull();
    expect(savedOrder()).toEqual(before);
    await clickMenu(await menu(), "Unpin");
    expect(host.querySelector(pinned)).toBeNull();
    expect(calls).toContainEqual({ path: "/api/groups/team", method: "PATCH", body: { pinned: false } });
    expect(savedOrder()).toEqual(before);
    expect([...host.querySelectorAll('[data-sidebar-section-id="section:Work"] [data-sidebar-row]')].map((r) => r.getAttribute("data-sidebar-row-id"))).toEqual(["regular", "team", "last"]);
  });

  it("renders a pinned group with the pin icon between chief and sections", async () => {
    const { host, row } = await mount([group("team", true)], [{ ...bot("chief"), chiefOfStaff: true }, bot("pinned", "Work", true), bot("regular")]);
    const tier = host.querySelector('[data-sidebar-priority-tier="pinned"]');
    expect(tier?.firstElementChild?.textContent).toBe("Pinned");
    expect(tier?.firstElementChild?.querySelector("button, svg, [draggable], [tabindex]")).toBeNull();
    expect(tier?.firstElementChild?.closest("[data-sidebar-item-drop-zone]")).toBeNull();
    expect(tier?.contains(row("team"))).toBe(true);
    expect(tier?.contains(row("pinned"))).toBe(true);
    expect(row("team").querySelector("svg.lucide-pin")).not.toBeNull();
    expect([...host.querySelectorAll("[data-sidebar-priority-tier], [data-sidebar-section-id]")].map((el) => el.getAttribute("data-sidebar-priority-tier") ?? el.getAttribute("data-sidebar-section-id"))).toEqual(["chief", "pinned", "section:Work"]);
  });

  it.each([false, true])("keeps a pinned group outside its collapsed section with icons=%s", async (icons) => {
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Work"]));
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, JSON.stringify(icons));
    const { row } = await mount([group("team", true)], [bot("regular"), bot("other", "Other")]);
    expect(row("team")?.closest('[data-sidebar-priority-tier="pinned"]')).not.toBeNull();
    expect(row("team").previousElementSibling?.textContent).toBe(icons ? undefined : "Pinned");
  });

  it("unpins a group once when dropped on a section heading", async () => {
    const { host, row, calls } = await mount([group("team", true)], [bot("regular"), bot("other", "Other")]);
    const target = host.querySelector('[data-sidebar-item-drop-zone="section:Other"] [data-sidebar-section-header]')!;
    await act(async () => fireDrag(row("team"), "dragstart"));
    await act(async () => fireDrag(target, "dragover"));
    expect(calls).toEqual([]);
    expect(row("team").closest(pinned)).not.toBeNull();
    await act(async () => fireDrag(target, "drop"));
    expect(calls).toEqual([{ path: "/api/groups/team", method: "PATCH", body: { section: "Other", pinned: false } }]);
    expect(savedOrder()).toMatchObject({ "section:Work": ["bot:regular"], "section:Other": ["bot:other", "group:team"] });
    expect(row("team").closest('[data-sidebar-section-id="section:Other"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-sidebar-row-id="team"]')).toHaveLength(1);
  });

  it.each(["Work", "Other"])("drops a pinned bot on a regular group in %s", async (section) => {
    const { row, calls } = await mount([group("team", false, section)], [bot("pin", "Work", true), bot("regular")]);
    await dragTo(row("pin"), row("team"));
    expect(calls).toEqual([{ path: "/api/bots/pin", method: "PATCH", body: { section, pinned: false } }]);
    expect(row("pin").nextElementSibling).toBe(row("team"));
    expect(savedOrder()[`section:${section}`].slice(0, 2)).toEqual(["bot:pin", "group:team"]);
  });

  it("keeps a bot dropped back into its saved section across a reload after 350 ms", async () => {
    const { row, host, calls, serverBots } = await mount([], [
      bot("sage", "Work", true), bot("elm", "Work", true), ...Array.from({ length: 32 }, (_, i) => bot(`b${i}`)),
    ]);
    await dragTo(row("sage"), row("b31"));
    expect(row("sage").nextElementSibling).toBe(row("b31"));
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    await act(async () => root!.unmount());
    host.remove();
    vi.useRealTimers();

    const reloaded = await mount([], serverBots());
    expect(reloaded.row("elm").closest(pinned)).not.toBeNull();
    expect(reloaded.row("sage").closest('[data-sidebar-section-id="section:Work"]')).not.toBeNull();
    expect(reloaded.row("sage").nextElementSibling).toBe(reloaded.row("b31"));
    expect(calls).toEqual([{ path: "/api/bots/sage", method: "PATCH", body: { section: "Work", pinned: false } }]);
  });

  it("sends the dropped bot's pending edits immediately and leaves other bots queued", async () => {
    const { dispatch, row, calls } = await mount([], [bot("pin", "Work", true), bot("other", "Other")]);
    await act(async () => {
      dispatch({ type: "updateBot", botId: "pin", patch: { name: "Edited" } });
      dispatch({ type: "updateBot", botId: "other", patch: { name: "Later" } });
    });
    await dragTo(row("pin"), row("other"));
    expect(calls).toEqual([{ path: "/api/bots/pin", method: "PATCH", body: { name: "Edited", section: "Other", pinned: false } }]);
    await flushTimers();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ path: "/api/bots/other", method: "PATCH", body: { name: "Later" } });
  });

  it.each(["team", "pin"])("moves %s by menu, including back to its saved section", async (id) => {
    const { row, calls, menu } = await mount([group("team", true)], [bot("pin", "Other", true), bot("regular")]);
    await clickMenu(await menu(id), "Move to section");
    await clickMenu(document.querySelector("[data-section-picker]")!, "Work");
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ section: "Work", pinned: false });
    expect(row(id).closest('[data-sidebar-section-id="section:Work"]')).not.toBeNull();
  });

  it.each(["team", "pin"])("restores the pin on %s after a rejected move", async (id) => {
    const work = id === "team" ? ["group:team", "bot:pin"] : ["bot:pin", "group:team"];
    const order = { "section:Work": work, "section:Other": ["bot:other"] };
    localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({ sectionOrder: Object.keys(order), itemOrder: order }));
    const { host, row, calls } = await mount([group("team", true)], [bot("pin", "Work", true), bot("other", "Other")], true);
    await dragTo(row(id), row("other"));
    expect(calls).toHaveLength(1);
    expect(row(id).closest(pinned)).not.toBeNull();
    expect(host.querySelector(pinned)?.querySelector("[data-sidebar-row]")).toBe(row(id));
    expect(savedOrder()).toEqual(order);
  });

  it("offers the saved section when its only row is pinned", async () => {
    const { host, row } = await mount([group("team", true)], [bot("other", "Other")]);
    await act(async () => fireDrag(row("team"), "dragstart"));
    const section = host.querySelector('[data-sidebar-item-drop-zone="section:Work"]')!;
    await act(async () => fireDrag(section, "drop"));
    expect(section.contains(row("team"))).toBe(true);
    expect(host.querySelector(pinned)).toBeNull();
  });

  it("keeps pins and chiefs on cancelled drags, files and invalid targets", async () => {
    const { host, row, calls } = await mount([group("team", true)], [
      { ...bot("chief", "Work", true), chiefOfStaff: true }, bot("other", "Other"), bot("pin", "Other", true),
    ]);
    const before = savedOrder();
    const target = host.querySelector('[data-sidebar-item-drop-zone="section:Other"]')!;
    await act(async () => fireDrag(row("team"), "dragstart"));
    await act(async () => fireDrag(target, "dragover"));
    await act(async () => fireDrag(row("team"), "dragend"));
    await act(async () => fireDrag(target, "drop"));
    await act(async () => fireDrag(row("team"), "dragstart"));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await act(async () => fireDrag(row("other"), "drop"));
    await dragTo(row("team"), target, ["Files"]);
    await dragTo(row("team"), row("other"), ["Files"]);
    await dragTo(row("team"), row("chief"));
    await dragTo(row("chief"), target);
    await flushTimers();
    expect(calls).toEqual([]);
    expect(savedOrder()).toEqual(before);
    expect(row("team").closest(pinned)).not.toBeNull();
    expect(row("chief").closest('[data-sidebar-priority-tier="chief"]')).not.toBeNull();
  });

  it("cancels the picker without moving the pin", async () => {
    const { menu, row, calls } = await mount([group("team", true)]);
    await clickMenu(await menu(), "Move to section");
    expect(document.querySelector("[data-section-picker]")).not.toBeNull();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await flushTimers();
    expect(document.querySelector("[data-section-picker]")).toBeNull();
    expect(row("team").closest(pinned)).not.toBeNull();
    expect(calls).toEqual([]);
  });

  it("moves an ordinary group by keyboard into a section whose first saved slot is pinned", async () => {
    const { row, calls } = await mount([group()], [bot("pin", "Other", true), bot("other", "Other")]);
    await act(async () => row("team").querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown", altKey: true })));
    expect(calls).toEqual([{ path: "/api/groups/team", method: "PATCH", body: { section: "Other" } }]);
    expect(row("pin").closest(pinned)).not.toBeNull();
  });

  it("Alt+Arrow skips regular rows and swaps same-section pinned rows only", async () => {
    const order = { "section:Work": ["group:team", "bot:regular", "bot:pinned"], "section:Other": ["bot:elsewhere"] };
    localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({ sectionOrder: ["section:Work", "section:Other"], itemOrder: order }));
    const { row } = await mount([group("team", true)], [bot("regular"), bot("pinned", "Work", true), bot("elsewhere", "Other", true)]);
    const down = async () => act(async () => row("team").querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown", altKey: true })));
    await down();
    expect(savedOrder()).toEqual({ ...order, unassigned: [], "section:Work": ["bot:pinned", "bot:regular", "group:team"] });
    await down();
    expect(savedOrder()).toEqual({ ...order, unassigned: [], "section:Work": ["bot:pinned", "bot:regular", "group:team"] });
  });

  it("drags a pinned group among same-section pins without moving regular slots", async () => {
    localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({ sectionOrder: ["section:Work"], itemOrder: { "section:Work": ["group:team", "bot:regular", "bot:pinned"] } }));
    const { row } = await mount([group("team", true)], [bot("regular"), bot("pinned", "Work", true)]);
    await act(async () => fireDrag(row("team"), "dragstart"));
    await act(async () => fireDrag(row("pinned"), "dragover"));
    await act(async () => fireDrag(row("pinned"), "drop"));
    expect(savedOrder()["section:Work"]).toEqual(["bot:pinned", "bot:regular", "group:team"]);
  });

  it.each(["touchend", "touchcancel"])("finishes a phone drag to the group's own collapsed section with %s", async (end) => {
    setTestViewport(360, 844);
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Work"]));
    const { host, row, calls } = await mount([group("team", true)], [bot("other", "Other"), bot("regular")]);
    const target = host.querySelector('[data-sidebar-item-drop-zone="section:Work"]')!;
    const source = row("team");
    vi.spyOn(host.querySelector("[data-sidebar-list]")!, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 0, 320, 600));
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new window.DOMRect(0, 200, 320, 50));
    await act(async () => touch(source, "touchstart"));
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    await act(async () => touch(source, "touchmove", 220));
    expect(calls).toEqual([]);
    await act(async () => touch(source, end));
    expect(calls).toEqual(end === "touchend" ? [{ path: "/api/groups/team", method: "PATCH", body: { section: "Work", pinned: false } }] : []);
    expect(target.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(pinned) !== null).toBe(end === "touchcancel");
  });

  it.each(["en", "ko"] as const)("labels the pins and the phone bot menu in %s", async (locale) => {
    setTestViewport(392, 844);
    persistPreference(locale);
    const { host, row } = await mount([group("team", true)]);
    await act(async () => touch(row("regular"), "touchstart"));
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    await act(async () => touch(row("regular"), "touchend"));
    expect(document.querySelector("[data-bot-menu] button")?.textContent).toBe(locale === "ko" ? "상단에 고정" : "Pin to top");
    expect(host.querySelector(pinned)?.firstElementChild?.textContent).toBe(locale === "ko" ? "고정됨" : "Pinned");
  });

  it.each([false, true])("opens the group menu after long-press and release with pinned=%s", async (pinned) => {
    setTestViewport(360, 844);
    const { row } = await mount([group("team", pinned)]);
    const target = row("team").querySelector("button")!;
    vi.spyOn(document, "elementFromPoint").mockReturnValue(target);
    await act(async () => touch(target, "touchstart"));
    await act(async () => void vi.advanceTimersByTime(LONG_PRESS_MS));
    await act(async () => touch(target, "touchend"));
    const menu = document.querySelector("[data-room-menu]");
    expect(menu).not.toBeNull();
    expect(menu?.querySelector("button")?.textContent).toBe(pinned ? "Unpin" : "Pin to top");
  });

  it("search hides a nonmatching pinned group and shows a matching one", async () => {
    const { host } = await mount([group("team", true)]);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search bots and messages"]')!;
    const search = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await search("absent");
    expect(host.querySelector('[data-sidebar-row-id="team"]')).toBeNull();
    expect(host.querySelector(pinned)).toBeNull();
    await search("team");
    expect(host.querySelector('[data-sidebar-row-id="team"]')).not.toBeNull();
    expect(host.querySelector(pinned)?.firstElementChild?.textContent).toBe("Pinned");
  });
it("Alt+Down moves a regular row past the next visible regular row, not a pinned one's old spot", async () => {
    const order = { "section:Work": ["bot:a", "bot:p", "bot:b"] };
    localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({ sectionOrder: ["section:Work"], itemOrder: order }));
    const { host, row } = await mount([], [bot("a"), bot("p", "Work", true), bot("b")]);
    await act(async () => row("a").querySelector('[role="button"]')!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown", altKey: true })));
    expect([...host.querySelectorAll('[data-sidebar-section-id="section:Work"] [data-sidebar-row]')].map((r) => r.getAttribute("data-sidebar-row-id"))).toEqual(["b", "a"]);
  });
});
