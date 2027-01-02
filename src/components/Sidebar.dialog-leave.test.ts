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

const event = (type: string, relatedTarget: Element | null) => new PointerEvent(type, { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget });
/** What a browser sends when the mouse goes from one element to another. */
const go = (from: Element | null, to: Element) => act(async () => {
  from?.dispatchEvent(event("pointerout", to));
  to.dispatchEvent(event("pointerover", from));
});
const text = (words: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((button) => button.textContent?.trim() === words)!;

/** New group with two bots through the + menu, the mouse where a person has it. */
async function makeGroup(host: HTMLElement) {
  const row = host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"]')!;
  const plus = host.querySelector<HTMLElement>('button[aria-label="New or share"]')!;
  await go(null, row);
  await go(row, plus);
  await act(async () => plus.click());
  const item = text("New group");
  await go(plus, item);
  await act(async () => item.click());
  const wizard = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await go(plus, wizard);
  await act(async () => { for (const each of [...wizard.querySelectorAll<HTMLElement>('[role="checkbox"]')].slice(0, 2)) each.click(); });
  const create = text("Create", wizard);
  await go(wizard, create);
  await act(async () => create.click());
  return create;
}

it.each([["body", () => document.body], ["nothing", () => null], ["body, and says left there", () => document.body]] as [string, () => Element | null][])("lists a new group once its window is gone, animations off (the browser names %s as the place before)", async (_name, before) => {
  const { host, chat } = await mount(true);
  const create = await makeGroup(host);
  await vi.waitFor(() => expect(create.isConnected).toBe(false));
  // the button went away under the mouse: the browser only says where the mouse is now
  await act(async () => {
    if (_name.includes("says left")) document.body.dispatchEvent(event("pointerout", chat));
    chat.dispatchEvent(event("pointerover", before()));
  });
  for (const clientX of [700, 720, 740]) await act(async () => { chat.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 1, clientX, clientY: 300, movementX: 20 })); });
  expect(host.querySelector('[data-sidebar-row-id="g1"]')).not.toBeNull();
});

it("gives the focus back to the + button when New group is closed", async () => {
  const { host } = await mount(true);
  const plus = host.querySelector<HTMLElement>('button[aria-label="New or share"]')!;
  await act(async () => plus.click());
  await act(async () => text("New group").click());
  expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  expect(document.activeElement).toBe(plus);
});

it("lists a new group once its window fades and the browser tells the mouse left it (animations on)", async () => {
  const { host, chat } = await mount(false);
  const create = await makeGroup(host);
  await go(create, chat);
  await vi.waitFor(() => expect(create.isConnected).toBe(false));
  expect(host.querySelector('[data-sidebar-row-id="g1"]')).not.toBeNull();
});

it("folds for a side pane after the delete question was cancelled, animations off", async () => {
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
  const { host, chat, render } = await mount(true);
  const row = host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"]')!;
  await go(null, row);
  await act(async () => row.querySelector('[role="button"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 200 })));
  const item = text("Delete", document.querySelector("[data-bot-menu]")!);
  await go(row, item);
  await act(async () => item.click());
  const cancel = text("Cancel");
  await act(async () => { cancel.dispatchEvent(event("pointerover", document.body)); });
  await act(async () => cancel.click());
  await vi.waitFor(() => expect(cancel.isConnected).toBe(false));
  await act(async () => { chat.dispatchEvent(event("pointerover", document.body)); });
  await act(async () => { chat.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 1, clientX: 700, clientY: 300, movementX: 20 })); });
  await render(true);
  expect(host.querySelector("[data-sidebar-search]")).toBeNull();
});
