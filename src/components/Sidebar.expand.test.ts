// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveFrame } from "@/lib/live-events";
import { StoreProvider, type Bot } from "@/state/store";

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

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path === "/api/bots?messages=200"
    ? Response.json({ bots: Array.from({ length: BOTS }, (_, i) => bot(i)), groups: [], computerControl: {} })
    : new Response("{}", { status: 404 })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => new Animation());
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onClose = () => {};
  const onUnfold = vi.fn();
  const render = (folded: boolean) => act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, folded, onClose, onUnfold }))));
  await render(false);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" } as LiveFrame), lastEventId: "" }));
  await vi.waitFor(() => expect(host.querySelectorAll('[data-sidebar-row-kind="bot"]')).toHaveLength(BOTS));
  return { host, render, onUnfold };
}
const go = (from: Element | null, to: Element) => act(async () => {
  from?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget: to }));
  to.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget: from }));
});

it.each(["Expand sidebar", "Search"])("is wide again after the pane went away, at the latest with %s", async (title) => {
  const { host, render } = await mount();
  const wide = () => host.querySelector("[data-sidebar-search]") !== null;
  await render(true); // a side pane is open: faces only
  expect(wide()).toBe(false);
  const row = host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"]')!;
  await go(null, row);
  await render(false); // the chat picked here has no pane
  const press = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title.startsWith(title));
  for (let tries = 0; tries < 3 && !wide(); tries++) {
    const button = press()!;
    await go(row, button);
    await act(async () => button.click());
  }
  const last = press() ?? row;
  await go(last, document.body);
  expect(wide()).toBe(true);
});
