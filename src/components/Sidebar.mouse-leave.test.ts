// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveFrame } from "@/lib/live-events";
import { StoreProvider, useStoreDispatch, type Action, type Bot, type Group } from "@/state/store";

import { Sidebar } from "./Sidebar";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}
const BOTS = 4;
const bot = (i: number): Bot => ({
  id: "b" + i, threadId: "t" + i, name: "Bot " + i, title: "", description: "", notifications: false, color: "blue", unread: false,
  busy: false, activity: "idle", modelSelection: { instanceId: "inst", model: "m" },
  messages: [{ id: "m" + i, at: 1, role: "user", kind: "text", text: "Hello" }],
});
const group = (id: string, name: string): Group => ({
  id, threadId: "t-" + id, name, memberIds: ["b0", "b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(reduced: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query.includes("prefers-reduced-motion") ? reduced : query.includes("min-width"),
    addEventListener: () => {}, removeEventListener: () => {},
  }) as unknown as MediaQueryList);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/bots?messages=200") return Response.json({ bots: Array.from({ length: BOTS }, (_, i) => bot(i)), groups: [], computerControl: {} });
    if (path === "/api/groups" && init?.method === "POST") return Response.json({ group: group("g1", JSON.parse(String(init.body)).name) });
    return new Response("{}", { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let dispatch!: (action: Action) => void;
  function Probe() {
    dispatch = useStoreDispatch();
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (folded: boolean) => act(async () => root.render(createElement(StoreProvider, null,
    createElement(Sidebar, { open: false, folded, onClose: () => {} }), createElement("main", { "data-chat": true }), createElement(Probe))));
  await render(false);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" } as LiveFrame), lastEventId: "" }));
  await vi.waitFor(() => expect(host.querySelectorAll('[data-sidebar-row-kind="bot"]')).toHaveLength(BOTS));
  return { host, render, chat: host.querySelector<HTMLElement>("[data-chat]")!, dispatch: (action: Action) => dispatch(action) };
}

const event = (type: string, relatedTarget: Element | null, pointerType = "mouse") => new PointerEvent(type, { bubbles: true, pointerType, pointerId: pointerType === "mouse" ? 1 : 2, relatedTarget });
/** What a browser sends when the mouse goes from one element to another. */
const go = (from: Element | null, to: Element | null, pointerType?: string) => act(async () => {
  from?.dispatchEvent(event("pointerout", to, pointerType));
  to?.dispatchEvent(event("pointerover", from, pointerType));
});
const row = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"]`)!;
const first = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-sidebar-row]")!.dataset.sidebarRowId;
const button = (words: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((each) => each.textContent?.trim().startsWith(words))!;
const openMenu = (on: HTMLElement) => act(async () => on.querySelector('[role="button"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 200 })));
const drag = (type: string, target: Element) => act(async () => {
  const sent = new MouseEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(sent, "dataTransfer", { value: new DataTransfer() });
  target.dispatchEvent(sent);
});

type Ui = Awaited<ReturnType<typeof mount>>;
/** Each starts with the mouse on b2 and ends with it away from the list. */
const ways: [string, (ui: Ui, on: HTMLElement) => Promise<void>][] = [
  ["into the chat", ({ chat }, on) => go(on, chat)],
  ["out of the window", (_ui, on) => go(on, null)],
  ["onto the bot's menu", async (_ui, on) => {
    await openMenu(on);
    await go(on, document.querySelector("[data-bot-menu]")!);
  }],
  ["onto the + menu's layer, gone with the click", async ({ host, chat }, on) => {
    const plus = host.querySelector<HTMLElement>('button[aria-label="New or share"]')!;
    await go(on, plus);
    await act(async () => plus.click());
    const layer = plus.parentElement!.querySelector<HTMLElement>(":scope > div.fixed.inset-0")!;
    await go(plus, layer);
    await act(async () => layer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(layer.isConnected).toBe(false);
    await go(null, chat);
  }],
  ["onto a dialog, gone with the click", async ({ chat }, on) => {
    await openMenu(on);
    await act(async () => button("Delete", document.querySelector("[data-bot-menu]")!).click());
    const cancel = button("Cancel");
    await go(on, cancel);
    await act(async () => cancel.click());
    await vi.waitFor(() => expect(cancel.isConnected).toBe(false));
    await go(null, chat);
  }],
  ["with a drag let go over the chat", async ({ chat }, on) => {
    vi.spyOn(document, "elementFromPoint").mockReturnValue(chat);
    await drag("dragstart", on);
    await act(async () => on.dispatchEvent(event("pointercancel", null)));
    await go(on, null);
    await drag("dragend", on);
    await go(null, chat);
  }],
  ["after a touch on the list", async ({ chat }, on) => {
    await go(null, on, "touch");
    await go(on, null, "touch");
    await go(on, chat);
  }],
  ["after a pen on the list", async ({ chat }, on) => {
    await go(null, on, "pen");
    await go(on, null, "pen");
    await go(on, chat);
  }],
];
const pin = ({ dispatch }: Ui, pinned = true) => act(async () => dispatch({ type: "botPatched", bot: { ...bot(3), pinned } }));

it.each(ways)("holds the rows under the mouse and lets them go once it is away: %s", async (_name, leave) => {
  const ui = await mount(true);
  const on = row(ui.host, "b2");
  await go(null, on);
  await pin(ui);
  expect(first(ui.host)).toBe("b0");
  await leave(ui, on);
  expect(first(ui.host)).toBe("b3");
  await pin(ui, false);
  expect(first(ui.host)).toBe("b0");
});

it.each(["touch", "pen"])("is free after a %s alone", async (pointerType) => {
  const ui = await mount(true);
  const on = row(ui.host, "b2");
  await go(null, on, pointerType);
  await go(on, null, pointerType);
  await pin(ui);
  expect(first(ui.host)).toBe("b3");
});

it("holds the row again when the mouse comes back to it from its menu", async () => {
  const ui = await mount(true);
  const on = row(ui.host, "b2");
  await go(null, on);
  await openMenu(on);
  const menu = document.querySelector<HTMLElement>("[data-bot-menu]")!;
  await go(on, menu);
  await go(menu, on);
  await pin(ui);
  expect(first(ui.host)).toBe("b0");
  await go(on, ui.chat);
  expect(first(ui.host)).toBe("b3");
});

it("keeps the rows still through a drag that never leaves its row", async () => {
  const ui = await mount(true);
  const on = row(ui.host, "b2");
  vi.spyOn(document, "elementFromPoint").mockReturnValue(on);
  await go(null, on);
  await pin(ui);
  await drag("dragstart", on);
  await drag("dragover", on);
  expect(first(ui.host)).toBe("b0");
  await drag("dragend", on);
  expect(first(ui.host)).toBe("b0");
});

it("keeps the rows still while the mouse crosses the chat on its way to them", async () => {
  const ui = await mount(true);
  const list = ui.host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 300, 600));
  await act(async () => { ui.chat.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 1, clientX: 340, clientY: 120, movementX: -60 })); });
  await pin(ui);
  await go(document.body, ui.chat);
  expect(first(ui.host)).toBe("b0");
});

it("keeps the end of the list under a folded heading until the mouse is gone", async () => {
  const ui = await mount(true);
  await act(async () => ui.dispatch({ type: "botPatched", bot: { ...bot(3), section: "Kitchen" } }));
  const list = ui.host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  Object.defineProperty(list, "clientHeight", { value: 500 });
  list.scrollTop = 300;
  const heading = ui.host.querySelector<HTMLElement>('[data-section="Kitchen"] button')!;
  const height = () => (list.firstElementChild as HTMLElement).style.minHeight;
  await go(null, heading);
  for (const open of ["false", "true", "false"]) {
    await act(async () => heading.click());
    expect([heading.getAttribute("aria-expanded"), height()]).toEqual([open, "800px"]);
  }
  await go(heading, ui.chat);
  expect(height()).toBe("");
});
