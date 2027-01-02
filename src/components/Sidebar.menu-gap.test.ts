// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveFrame } from "@/lib/live-events";
import { StoreProvider, useStoreDispatch, type Action, type Bot } from "@/state/store";

import { Sidebar } from "./Sidebar";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}
const BOTS = 6;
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
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/bots?messages=200") return Response.json({ bots: Array.from({ length: BOTS }, (_, i) => bot(i)), groups: [], computerControl: {} });
    if (init?.method === "DELETE") return Response.json({ ok: true });
    const id = path.split("/").at(-1)!;
    if (init?.method !== "PATCH") return new Response("{}", { status: 404 });
    return Response.json({ bot: { ...bot(Number(id.slice(1))), ...JSON.parse(String(init.body)) } });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let dispatch!: (action: Action) => void;
  function Probe() {
    dispatch = useStoreDispatch();
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const chat = document.body.appendChild(document.createElement("main"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, folded: false, onClose: () => {} }), createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
    chat.remove();
  };
  await act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" } as LiveFrame), lastEventId: "" }));
  await vi.waitFor(() => expect(host.querySelectorAll('[data-sidebar-row-kind="bot"]')).toHaveLength(BOTS));
  return { host, chat, dispatch: (action: Action) => dispatch(action) };
}

/** What a browser sends when the mouse goes from one element to another. */
const go = (from: Element | null, to: Element) => act(async () => {
  from?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget: to }));
  to.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget: from }));
});

it.each(["Archive", "Delete"])("closes the gap when a bot goes with %s from its menu", async (choice) => {
  const { host } = await mount();
  const row = host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"]')!;
  const box = row.parentElement!;
  const count = box.childElementCount;
  await go(null, row);
  await act(async () => row.querySelector('[role="button"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 200 })));
  const menu = document.querySelector<HTMLElement>("[data-bot-menu]")!;
  const item = [...menu.querySelectorAll("button")].find((button) => button.textContent?.startsWith(choice))!;
  await go(row, item);
  await act(async () => item.click());
  if (choice === "Delete") {
    const confirm = [...document.querySelectorAll<HTMLElement>('[role="dialog"] button, [role="alertdialog"] button')].find((button) => button.textContent === "Delete")!;
    await go(item, confirm);
    await act(async () => confirm.click());
  }
  expect(host.querySelector('[data-sidebar-row-id="b2"]')).toBeNull();
  expect(box.childElementCount).toBe(count - 1);
});
