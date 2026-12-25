// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveFrame } from "@/lib/live-events";
import { StoreProvider, useStoreDispatch, type Action, type Bot, type Message } from "@/state/store";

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
// Frames as the server writes them; LiveFrame keeps only the transport fields.
const line = (fields: { kind: "message"; threadId: string; message: Message }): LiveFrame => fields;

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
  let dispatch!: (action: Action) => void;
  function Probe() {
    dispatch = useStoreDispatch();
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }), createElement(Probe))));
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
  return { emit, drawnBy, dispatch: (action: Action) => dispatch(action) };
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
