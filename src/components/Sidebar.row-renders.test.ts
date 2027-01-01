// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveFrame } from "@/lib/live-events";
import { sectionIdFor } from "@/lib/sidebar-order";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";
import { StoreProvider, useStoreDispatch, useStoreRead, type Action, type Bot, type Group, type Message } from "@/state/store";

import { Sidebar } from "./Sidebar";

const rows = vi.hoisted(() => ({ drawn: [] as string[] }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- counts the real BotAvatar's renders, one per bot row; it still renders.
vi.mock("./Avatar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./Avatar")>();
  return { ...actual, BotAvatar: (props: ComponentProps<typeof actual.BotAvatar>) => { rows.drawn.push((props.bot as Bot).id); return createElement(actual.BotAvatar, props); } };
});

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const BOTS = 20;
const bot = (i: number): Bot => ({
  id: "b" + i, threadId: "t" + i, name: "Bot " + i, title: "", description: "", notifications: false, color: "blue", unread: false,
  busy: false, activity: "idle", modelSelection: { instanceId: "inst", model: "m" },
  messages: [{ id: "m" + i, at: 1, role: "user", kind: "text", text: "Hello" }],
});
const group = (id: string): Group => ({
  id, threadId: "t-" + id, name: "Room " + id, memberIds: ["b0"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
});
// Frames as the server writes them; LiveFrame keeps only the transport fields.
const line = (fields: { kind: "message"; threadId: string; message: Message }): LiveFrame => fields;

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(open = false, groups: Group[] = []) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/bots?messages=200") return Response.json({ bots: Array.from({ length: BOTS }, (_, i) => bot(i)), groups, computerControl: {} });
    const id = path.split("/").at(-1)!;
    if (init?.method !== "PATCH") return new Response("{}", { status: 404 });
    const saved = JSON.parse(String(init.body));
    return Response.json(path.startsWith("/api/groups/") ? { group: { ...group(id), ...saved } } : { bot: { ...bot(Number(id.slice(1))), ...saved } });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let dispatch!: (action: Action) => void;
  let read!: ReturnType<typeof useStoreRead>;
  function Probe() {
    read = useStoreRead();
    dispatch = useStoreDispatch();
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (folded: boolean) => act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open, folded, onClose: () => {} }), createElement(Probe))));
  await render(false);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const emit = (frame: LiveFrame) => FakeEventSource.last!.onmessage!({ data: JSON.stringify(frame), lastEventId: "" });
  await act(async () => emit({ kind: "hello", resumed: false, cursor: "c0" }));
  await vi.waitFor(() => expect(host.querySelectorAll('[data-sidebar-row-kind="bot"]')).toHaveLength(BOTS));
  /** The bot rows that rendered again for one change. */
  const drawnBy = async (change: () => void) => {
    rows.drawn = [];
    await act(async () => change());
    return [...new Set(rows.drawn)].sort();
  };
  return { host, read, emit, drawnBy, render, dispatch: (action: Action) => dispatch(action) };
}

it("draws only that bot's row again when a line lands in its chat", async () => {
  const ui = await mount();
  expect(await ui.drawnBy(() => ui.emit(line({ kind: "message", threadId: "t5", message: { id: "new-5", parentId: "m5", at: 2, role: "bot", kind: "text", text: "Done." } })))).toEqual(["b5"]);
});

it("draws only that bot's row again when it starts working", async () => {
  const ui = await mount();
  expect(await ui.drawnBy(() => ui.dispatch({ type: "botPatched", bot: { ...bot(7), busy: true, activity: "working" } }))).toEqual(["b7"]);
});

it("draws no bot row again for a turn start that changes no bot", async () => {
  const ui = await mount();
  expect(await ui.drawnBy(() => ui.emit({ kind: "runtime", event: { type: "turn.started", threadId: "t7", turnId: "turn-7" } }))).toEqual([]);
});

it("draws no bot row again when Settings opens", async () => {
  const ui = await mount();
  expect(await ui.drawnBy(() => ui.dispatch({ type: "toggleAppSettings", open: true }))).toEqual([]);
});

it("draws only the row left and the row picked again on a bot switch", async () => {
  const ui = await mount();
  await ui.drawnBy(() => ui.dispatch({ type: "select", id: "b2" }));
  expect(await ui.drawnBy(() => ui.dispatch({ type: "select", id: "b3" }))).toEqual(["b2", "b3"]);
});

it.each([true, false])("changes the list at once when the right pane turns folded to %s under the mouse, and its order only once the mouse is gone", async (folded) => {
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
  const { host, render, dispatch } = await mount();
  await render(!folded);
  const first = () => host.querySelector<HTMLElement>("[data-sidebar-row]")!.dataset.sidebarRowId;
  const row = host.querySelector<HTMLElement>('[data-sidebar-row-id="b3"]')!;
  const icons = () => !host.querySelector("[data-sidebar-search]");
  expect(icons()).toBe(!folded);
  await act(async () => row.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(3), pinned: true } }));
  await render(folded);
  expect([icons(), first()]).toEqual([folded, "b0"]);
  await act(async () => document.body.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  expect([icons(), first()]).toEqual([folded, "b3"]);
});

function searchBox(host: HTMLElement) {
  const input = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { input, type };
}

it.each<[string, string, string[]]>([
  ["old", "t2", []],
  ["old", "earlier", []],
  ["old", "earlier", ["older"]],
  ["old", "earlier", ["oldx", "old"]],
  ["검색", "earlier", ["검색어"]],
])("keeps edits to %s while a hit in %s opens (%j)", async (query, threadId, edits) => {
  const { host, read } = await mount();
  const { input, type } = searchBox(host);
  const hit = { threadId, botId: "b2", name: "Bot 2", messageId: "m2", role: "user", kind: "text", at: 1, snippet: query, matchStart: 0, matchLength: query.length, onActivePath: true };
  let release!: (answer: Response) => void;
  vi.mocked(fetch).mockImplementation(async url => {
    if (String(url).startsWith("/api/search?")) return Response.json({ hits: [hit] });
    if (url === "/api/bots/b2/tasks/earlier") return new Promise<Response>(resolve => { release = resolve; });
    return Response.json({});
  });
  await type(query);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-search-results] button")!.click());
  if (threadId === "earlier") {
    expect(input.value).toBe(query);
    for (const edit of edits) await type(edit);
    await act(async () => release(Response.json({ bot: { ...bot(2), threadId } })));
  }
  expect(read().focusMessage).toMatchObject({ threadId, messageId: "m2", query });
  const current = edits.at(-1) ?? query;
  expect(input.value).toBe(current === query ? "" : current);
});

it.each([
  { edits: ["", "o", "ol", "old"], left: "old" },
  { edits: ["oldx", "old"], left: "" },
])("opens an older hit while $edits is typed between the steps of a chat save", async ({ edits, left }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let idle!: IdleRequestCallback;
  vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => { idle = run; return 1; });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  const { host, read } = await mount();
  const { input, type } = searchBox(host);
  const saved = () => localStorage.getItem(SNAPSHOT_CACHE_KEY);
  const hit = { threadId: "earlier", botId: "b2", name: "Bot 2", messageId: "m2", role: "user", kind: "text", at: 1, snippet: "old", matchStart: 0, matchLength: 3, onActivePath: true };
  let release!: (answer: Response) => void;
  vi.mocked(fetch).mockImplementation(async url => {
    if (String(url).startsWith("/api/search?")) return Response.json({ hits: [hit] });
    if (url === "/api/bots/b2/tasks/earlier") return new Promise<Response>(resolve => { release = resolve; });
    return Response.json({});
  });
  await act(async () => input.focus());
  await type("old");
  await act(async () => host.querySelector<HTMLButtonElement>("[data-search-results] button")!.click());
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  for (const edit of edits) {
    await type(edit);
    idle({ didTimeout: false, timeRemaining: () => 0 });
    expect(saved()).toBeNull();
  }
  await act(async () => release(Response.json({ bot: { ...bot(2), threadId: "earlier" } })));
  expect(read().focusMessage).toMatchObject({ threadId: "earlier", messageId: "m2", query: "old" });
  expect({ text: input.value, typing: document.activeElement === input }).toEqual({ text: left, typing: left !== "" });
  for (let i = 0; !saved() && i <= BOTS; i++) idle({ didTimeout: false, timeRemaining: () => 20 });
  expect(JSON.parse(saved()!).selectedId).toBe("b2");
});

it("leaves the search field to the person typing in it when the right pane opens", async () => {
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
  const { host, render } = await mount();
  const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
  await act(async () => search.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  search.focus();
  await render(true);
  await act(async () => document.body.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  search.blur();
  await render(true);
  expect(search.isConnected).toBe(true);
  await render(false);
  await render(true);
  expect(search.isConnected).toBe(false);
});

it.each(["left", "right"])("holds the first chat on the way to the %s sidebar and releases on a turn away", async (side) => {
  const { host, dispatch } = await mount();
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  const left = side === "left";
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(left ? 0 : 800, 80, 300, 600));
  const first = () => list.querySelector<HTMLElement>("[data-sidebar-row]")!;
  const a = first();
  const pin = (pinned: boolean) => act(async () => dispatch({ type: "botPatched", bot: { ...bot(3), pinned } }));
  const move = (distance: number, step: number) => act(async () => {
    document.body.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true, pointerType: "mouse", clientX: left ? 300 + distance : 800 - distance, clientY: 120, movementX: left ? -step : step,
    }));
  });
  await move(40, 60);
  await pin(true);
  await move(30, 10);
  expect(first()).toBe(a);
  await act(async () => a.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  expect(first()).toBe(a);
  await act(async () => a.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
  expect(first().dataset.sidebarRowId).toBe("b3");
  await move(40, 60);
  await pin(false);
  expect(first().dataset.sidebarRowId).toBe("b3");
  await move(60, -20);
  expect(first()).toBe(a);
  await move(40, 60);
  await pin(true);
  await act(async () => document.body.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })));
  expect(first().dataset.sidebarRowId).toBe("b3");
});

it("keeps the chats in place through a click in the search field on the way into the sidebar", async () => {
  const { host, dispatch } = await mount();
  const first = () => host.querySelector<HTMLElement>("[data-sidebar-row]")!.dataset.sidebarRowId;
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 300, 600));
  const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
  await act(async () => search.dispatchEvent(new PointerEvent("pointermove", {
    bubbles: true, pointerType: "mouse", clientX: 100, clientY: 60, movementX: -260,
  })));
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(3), pinned: true } }));
  expect(first()).toBe("b0");
  await act(async () => search.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" })));
  expect(first()).toBe("b0");
  await act(async () => {
    search.focus();
    search.click();
  });
  await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "b" })));
  expect([document.activeElement, first()]).toEqual([search, "b0"]);
  await act(async () => document.body.dispatchEvent(new PointerEvent("pointermove", {
    bubbles: true, pointerType: "mouse", clientX: 500, clientY: 60, movementX: 400,
  })));
  expect(first()).toBe("b3");
});

it("keeps a waiting pin behind a slipped press until the mouse actually leaves", async () => {
  const { host, dispatch } = await mount();
  const first = () => host.querySelector<HTMLElement>("[data-sidebar-row]")!;
  const row = first();
  vi.spyOn(document, "elementFromPoint").mockReturnValue(row);
  const pointer = (type: string, relatedTarget: Element | null = null) => act(async () => {
    row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", relatedTarget }));
  });
  const dataTransfer = new DataTransfer();
  const drag = (type: string) => act(async () => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    row.dispatchEvent(event);
  });
  await pointer("pointerover");
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(3), pinned: true } }));
  expect(first()).toBe(row);
  await drag("dragstart");
  await pointer("pointercancel");
  await pointer("pointerout");
  expect(first()).toBe(row);
  await drag("dragend");
  await pointer("pointerover");
  expect(first()).toBe(row);
  await pointer("pointerout", document.body);
  expect(first().dataset.sidebarRowId).toBe("b3");
});

it.each(["[data-sidebar-search] input", "[data-sidebar-update]", "[data-sidebar-resize]"])("keeps the row on a trip to %s and back", async (selector) => {
  const { host, dispatch } = await mount();
  const first = () => host.querySelector<HTMLElement>("[data-sidebar-row]")!;
  const row = first();
  const other = host.querySelector<HTMLElement>(selector)!;
  await act(async () => row.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(3), pinned: true } }));
  await act(async () => row.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: other })));
  expect(first()).toBe(row);
  await act(async () => other.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: row })));
  expect(first()).toBe(row);
  await act(async () => row.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
  expect(first().dataset.sidebarRowId).toBe("b3");
});

it("unfolds immediately when the person presses Expand", async () => {
  const { host, render } = await mount();
  await render(true);
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 64, 600));
  const expand = host.querySelector<HTMLButtonElement>('button[title^="Expand sidebar"]')!;
  await act(async () => expand.dispatchEvent(new PointerEvent("pointermove", {
    bubbles: true, pointerType: "mouse", clientX: 30, movementX: -500,
  })));
  await act(async () => expand.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  await act(async () => expand.click());
  await render(false);
  expect(host.querySelector("[data-sidebar-search]")).not.toBeNull();
});

it.each([
  ["pins a bot", "b3", ["Pin to top"], ["b3", "g1", "g2"]],
  ["unpins a bot", "b3", ["Pin to top", "Unpin"], ["g1", "g2", "b0"]],
  ["makes a Chief of Staff", "b3", ["Make Chief of Staff"], ["b3", "g1", "g2"]],
  ["removes the Chief of Staff", "b3", ["Make Chief of Staff", "Remove Chief of Staff"], ["g1", "g2", "b0"]],
  ["moves a bot to a section", "b3", ["Move to section", "Kitchen"], ["b3", "b9"]],
  ["moves a bot to a new section", "b3", ["Move to section", "+Garden"], ["b3"]],
  ["pins a group", "g2", ["Pin to top"], ["g2", "g1", "b0"]],
  ["moves a group to a section", "g2", ["Move to", "Kitchen"], ["b9", "g2"]],
  ["moves a group to a new section", "g2", ["Move to", "+Garden"], ["g2"]],
])("%s at once from the menu while the mouse stays, and still holds news", async (_name, id, choices, shown) => {
  const { host, emit, dispatch } = await mount(false, [group("g1"), group("g2")]);
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(9), section: "Kitchen" } }));
  const row = () => host.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"]`)!;
  const ids = (within: Element) => [...within.querySelectorAll<HTMLElement>("[data-sidebar-row]")].map((each) => each.dataset.sidebarRowId);
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  const section = choices.at(-1)!.replace("+", "");
  const place = () => choices[0]!.startsWith("Move")
    ? ids(list.querySelector(`[data-sidebar-section-id="${sectionIdFor(section)}"]`) ?? document.createElement("div")).sort()
    : ids(list).slice(0, 3);
  await act(async () => row().dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  const press = (label: string) => act(async () => {
    const menu = [...document.querySelectorAll<HTMLElement>("[data-bot-menu], [data-room-menu], [data-section-picker]")].findLast((each) => !each.dataset.closing)!;
    if (!label.startsWith("+")) return [...menu.querySelectorAll("button")].find((button) => button.textContent?.startsWith(label))!.click();
    const input = menu.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, label.slice(1));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    menu.querySelector("form")!.requestSubmit();
  });
  for (const choice of choices) {
    if (choice === choices[0] || !choices[0]!.startsWith("Move")) {
      const pressed = row().querySelector<HTMLElement>("[data-list-press]") ?? row();
      await act(async () => pressed.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 200 })));
    }
    await press(choice);
    if (choice === "Pin to top" || choice === "Make Chief of Staff") expect(ids(list)[0]).toBe(id);
  }
  expect(place()).toEqual(shown);
  const settled = ids(list);
  await act(async () => emit({ kind: "bots.order", botIds: [7, ...Array.from({ length: BOTS }, (_, i) => i).filter((i) => i !== 7)].map((i) => "b" + i) } as LiveFrame));
  expect(ids(list)).toEqual(settled);
  await act(async () => row().dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
  expect(ids(list)).not.toEqual(settled);
});

it("shows each Alt+Down move while the pointer stays over the list", async () => {
  const { host } = await mount();
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  const order = () => [...list.querySelectorAll<HTMLElement>("[data-sidebar-row]")].slice(0, 3).map(row => row.dataset.sidebarRowId);
  const first = list.querySelector<HTMLElement>('[data-sidebar-row-id="b0"] [role="button"]')!;
  const down = () => act(async () => first.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown", altKey: true })));
  await act(async () => first.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  expect(order()).toEqual(["b0", "b1", "b2"]);
  await down();
  expect(order()).toEqual(["b1", "b0", "b2"]);
  await down();
  expect(order()).toEqual(["b1", "b2", "b0"]);
});

it.each(["hover", "Shift", "search", "touch", "pen"])("holds places through a sync after %s and keeps the news live", async (change) => {
  const { host, emit } = await mount();
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  const row = (i: number) => list.querySelector<HTMLElement>(`[data-sidebar-row-id="b${i}"]`)!;
  const first = () => list.querySelector<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRowId;
  const over = row(3);
  await act(async () => over.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  if (change === "Shift") await act(async () => over.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Shift" })));
  if (change === "touch" || change === "pen") await act(async () => {
    over.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: change, pointerId: 2 }));
    over.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: change, pointerId: 2, relatedTarget: document.body }));
  });
  if (change === "search") await act(async () => {
    const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "bot");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    emit({ kind: "bots.order", botIds: [7, ...Array.from({ length: BOTS }, (_, i) => i).filter(i => i !== 7)].map(i => "b" + i) } as LiveFrame);
    emit({ kind: "bot", bot: { ...bot(4), busy: true, activity: "working" } } as LiveFrame);
    emit({ kind: "bot.deleted", botId: "b2" } as LiveFrame);
  });
  expect(first()).toBe("b0");
  expect(row(3)).toBe(over);
  expect(row(2)).toBeNull();
  expect(row(4).textContent).toContain("Working");
  await act(async () => over.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
  expect(first()).toBe("b7");
});

it("keeps the last search hit in place when a rename removes the match", async () => {
  const { host, dispatch } = await mount();
  const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(3), name: "Zoe" } }));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "z");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const row = host.querySelector<HTMLElement>('[data-sidebar-row-id="b3"]')!;
  const section = row.closest("[data-sidebar-section-id]")!;
  expect(section.previousElementSibling).toBeNull();
  await act(async () => row.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  await act(async () => dispatch({ type: "botPatched", bot: bot(3) }));
  expect(section.previousElementSibling).toBeNull();
  expect(row.isConnected).toBe(true);
});

it("takes the chat you leave out of a closed section with the click, the mouse still on the list", async () => {
  const { host, dispatch, emit } = await mount();
  await act(async () => { for (const i of [1, 2]) dispatch({ type: "botPatched", bot: { ...bot(i), section: "A" } }); });
  const shown = () => [1, 2].filter((i) => host.querySelector(`[data-sidebar-row-id="b${i}"]`));
  const click = (selector: string) => act(async () => {
    const target = host.querySelector<HTMLElement>(selector)!;
    target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    target.click();
  });
  await click('[data-sidebar-row-id="b1"] [role="button"]');
  await click(`[data-sidebar-section-id="${sectionIdFor("A")}"] [data-sidebar-section-header] button`);
  expect(shown()).toEqual([1]);
  await click('[data-sidebar-row-id="b5"] [role="button"]');
  expect(shown()).toEqual([]);
  await act(async () => dispatch({ type: "select", id: "b2" }));
  expect(shown()).toEqual([2]);
  const header = host.querySelector(`[data-sidebar-section-id="${sectionIdFor("A")}"] [data-sidebar-section-header]`)!;
  expect(header.textContent).toContain("· 1");
  await act(async () => emit({ kind: "bot.deleted", botId: "b2" } as LiveFrame));
  expect(header.textContent).toContain("· 1");
});

it.each([["desktop", false], ["phone", true]])("shows live news on its row with the very frame that brings it, on a %s", async (_name, phone) => {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query.includes("max-width") ? phone : query.includes("min-width") && !phone,
    addEventListener: () => {}, removeEventListener: () => {},
  }) as unknown as MediaQueryList);
  const { host, emit, dispatch } = await mount(phone);
  const row = (i: number) => host.querySelector<HTMLElement>(`[data-sidebar-row-id="b${i}"]`)!;
  const order = () => [...host.querySelectorAll<HTMLElement>('[data-sidebar-row-kind="bot"]')].map((each) => each.dataset.sidebarRowId);
  const send = (frame: object) => act(async () => emit(frame as LiveFrame));
  const news = (i: number, fields: Partial<Bot>) => {
    const { messages: _messages, ...rest } = bot(i);
    return send({ kind: "bot", bot: { ...rest, ...fields } });
  };

  await act(async () => dispatch({ type: "instances", instances: [{ instanceId: "inst", driverKind: "codex", displayName: "Engine", models: { default: "m", options: [{ id: "m", label: "Model One" }] }, snapshot: { state: "available" } }] } as unknown as Action));
  expect(row(3).querySelector('[data-sidebar-model-row]')?.textContent, "model").toContain("Model One");
  expect(row(3).querySelector("[data-sidebar-model-dot]"), "model dot").not.toBeNull();

  await send(line({ kind: "message", threadId: "t3", message: { id: "new3", parentId: "m3", at: 2, role: "bot", kind: "text", text: "Done" } }));
  await news(3, { unread: true, activeLeafId: "new3" });
  expect(row(3).querySelector("[data-sidebar-unread-count]")?.textContent, "unread count").toBe("1");

  await news(4, { busy: true, activity: "working" });
  expect(row(4).textContent, "working mark").toContain("Working");
  await news(4, { busy: false, activity: "idle" });
  expect(row(4).textContent, "working mark gone").not.toContain("Working");

  await send(line({ kind: "message", threadId: "t5", message: { id: "w5", parentId: "m5", at: 2, role: "bot", kind: "launch", text: "Launched ALPHA | Model One | high\nSession: aaaaaaaa-1" } }));
  await act(async () => dispatch({ type: "setTerminalPanes", panes: {}, threads: { b5: [{ sessionId: "aaaaaaaa-1", label: "ALPHA | Model One | high" }] } }));
  expect(row(5).querySelector("[data-sidebar-worker-status]")?.textContent, "worker row").toBe("1 worker");

  await send({ kind: "bots.order", botIds: [7, ...Array.from({ length: BOTS }, (_, i) => i).filter((i) => i !== 7)].map((i) => "b" + i) });
  expect(order()[0], "order").toBe("b7");

  await news(8, { name: "Willow" });
  const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Willow");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(order(), "search finds the new name").toEqual(["b8"]);
});
