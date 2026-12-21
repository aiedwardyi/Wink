import { setTestViewport } from "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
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
  const menu = async (id = "team") => {
    await act(async () => row(id).querySelector("button, [role=button]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 })));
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
    await dragTo(row("team"), row("pin"));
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
