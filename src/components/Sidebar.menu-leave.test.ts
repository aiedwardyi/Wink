// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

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

const event = (type: string, relatedTarget: Element | null) => new PointerEvent(type, { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget });
/** What a browser sends when the mouse goes from one element to another. */
const go = (from: Element | null, to: Element) => act(async () => {
  from?.dispatchEvent(event("pointerout", to));
  to.dispatchEvent(event("pointerover", from));
});

const added = (i: number): Bot => ({ ...bot(i), name: "New " + i });
const moveOn = (chat: Element) => act(async () => { for (const clientX of [700, 730, 760]) chat.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 1, clientX, clientY: 300, movementX: 30 })); });

// the catcher is gone at once, so no browser can say "left" on it; what it names as the place before differs
describe.each([["nothing", () => null], ["the page", () => document.body], ["what is left around it", (around: Element) => around], ["the box around it, and says left there", (around: Element) => around]] as [string, (around: Element) => Element | null][])("+ closed by a click beside it, animations on (the browser names %s)", (_name, before) => {
  async function closePlus() {
    vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
    const ui = await mount(false);
    const row = ui.host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"]')!;
    const plus = ui.host.querySelector<HTMLElement>('button[aria-label="New or share"]')!;
    await go(null, row);
    await go(row, plus);
    await act(async () => plus.click());
    const catcher = plus.parentElement!.querySelector<HTMLElement>(":scope > div.fixed.inset-0")!;
    const around = catcher.parentElement!;
    await go(plus, catcher);
    await act(async () => catcher.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(catcher.isConnected).toBe(false);
    await act(async () => {
      if (_name === "the box around it, and says left there") around.dispatchEvent(event("pointerout", ui.chat));
      ui.chat.dispatchEvent(event("pointerover", before(around)));
    });
    await moveOn(ui.chat);
    return ui;
  }
  it("shows a bot that comes in while the mouse is in the chat", async () => {
    const { host, chat, dispatch } = await closePlus();
    await act(async () => dispatch({ type: "botAdded", bot: added(9), activate: false }));
    await moveOn(chat);
    expect(host.querySelector('[data-sidebar-row-id="b9"]')).not.toBeNull();
  });
  it("folds to small icons when a side pane opens", async () => {
    const { host, chat, render } = await closePlus();
    await render(true);
    await moveOn(chat);
    expect(host.querySelector("[data-sidebar-search]")).toBeNull();
  });
});
