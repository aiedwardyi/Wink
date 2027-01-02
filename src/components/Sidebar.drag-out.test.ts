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
const BOTS = 3;
const bot = (i: number): Bot => ({
  id: "b" + i, threadId: "t" + i, name: "Bot " + i, title: "", description: "", notifications: false, color: "blue", unread: false, section: "Work",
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
  const saved = vi.mocked(fetch);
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
  return { host, chat, saved, dispatch: (action: Action) => dispatch(action) };
}

/** What a browser sends when the mouse goes from one element to another. */
const go = (from: Element | null, to: Element) => act(async () => {
  from?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget: to }));
  to.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", pointerId: 1, relatedTarget: from }));
});

const data = { effectAllowed: "all", dropEffect: "none", types: [] as string[], setData() {}, getData: () => "", setDragImage() {} };
const drag = (type: string, target: Element, relatedTarget: Element | null = null) => act(async () => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { dataTransfer: { value: data }, relatedTarget: { value: relatedTarget } });
  target.dispatchEvent(event);
});

it("offers Unassigned as soon as a bot is picked up, so the last bot of a section can be dragged out of it", async () => {
  const { host, saved } = await mount();
  const row = host.querySelector<HTMLElement>('[data-sidebar-row-id="b2"]')!;
  expect(host.querySelector('[data-sidebar-section-id="unassigned"]')).toBeNull();
  await go(null, row);
  await drag("dragstart", row);
  // the way down from the last row of the last section meets no other row
  await drag("dragover", row);
  await drag("dragover", host.querySelector("[data-sidebar-list]")!);
  const place = host.querySelector<HTMLElement>('[data-sidebar-section-id="unassigned"]');
  expect(place).not.toBeNull();
  await drag("dragover", place!);
  await drag("drop", place!);
  await drag("dragend", row);
  await vi.waitFor(() => expect(saved.mock.calls.some(([path, init]) => String(path).endsWith("/b2") && init?.method === "PATCH" && JSON.parse(String(init.body)).section === "")).toBe(true));
});

it("draws the line where a dropped chat lands, and none where a drop is not taken", async () => {
  const { host, chat, dispatch } = await mount();
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(0), pinned: true } }));
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(1), section: "Field" } }));
  const row = (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"]`)!;
  const field = host.querySelector<HTMLElement>('[data-sidebar-section-id="section:Field"]')!;
  const line = () => host.querySelector("[data-sidebar-bot-drop-marker]");
  await drag("dragstart", row("b2"));
  for (const refused of [row("b0"), host.querySelector("[data-sidebar-list]")!]) {
    await drag("dragover", field.querySelector("[data-section]")!);
    expect(row("b1").compareDocumentPosition(line()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await drag("dragover", refused);
    expect(line()).toBeNull();
  }
  await drag("dragover", field.querySelector("[data-section]")!);
  await drag("dragleave", field, chat);
  expect(line()).toBeNull();
  await drag("dragover", field.querySelector("[data-section]")!);
  await drag("drop", field.querySelector("[data-section]")!);
  expect([...field.querySelectorAll<HTMLElement>("[data-sidebar-row]")].map((each) => each.dataset.sidebarRowId)).toEqual(["b1", "b2"]);
});

it("leaves no empty space under a folded last section once a drag ends over the chat", async () => {
  const { host, dispatch } = await mount();
  await act(async () => dispatch({ type: "botPatched", bot: { ...bot(2), section: "Zoo" } }));
  const list = host.querySelector<HTMLElement>("[data-sidebar-list]")!;
  Object.defineProperty(list, "clientHeight", { value: 500 });
  const height = () => (list.firstElementChild as HTMLElement).style.minHeight;
  const heading = host.querySelector<HTMLElement>('[data-section="Zoo"] button')!;
  const row = (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"]`)!;
  await go(null, heading);
  await act(async () => heading.click());
  expect(height()).toBe("500px");
  await go(heading, row("b0"));
  await drag("dragstart", row("b0"));
  await act(async () => row("b0").dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerType: "mouse", pointerId: 1 })));
  await drag("dragover", row("b1"));
  await drag("dragend", row("b0"));
  expect(height()).toBe("");
});
