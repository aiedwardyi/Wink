// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../../server/contracts";
import type { LiveStep } from "../../shared/turn-step";
import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type Message } from "@/state/store";

import { ChatView } from "./ChatView";

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const user: Message = { id: "u1", at: 100_000, role: "user", kind: "text", text: "Check the preview" };
const bot = (messages: Message[], busy = true): Bot => ({
  id: "b1", threadId: "t1", name: "Teacher", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy, activity: "working", modelSelection: { instanceId: "inst", model: "m" }, messages,
});

let store: ReturnType<typeof useStore>;
let host: HTMLDivElement;
let unmount: (() => Promise<void>) | undefined;
let showChat = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  document.documentElement.dataset.skin = "terminal";
  showChat = true;
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.skin;
});

const frame = (value: object, lastEventId = "") => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId }));
const step = (event: Partial<RuntimeEvent>, id: string) =>
  frame({ kind: "runtime", event: { threadId: "t1", turnId: "turn-1", ...event } }, id);
const tool = { type: "item.started", itemType: "tool", itemId: "cmd", eventId: "start" } as const;
const iso = (at: number) => new Date(at).toISOString();
const runtime = (type: string, turnId = "turn-1") => frame({ kind: "runtime", event: { type, threadId: "t1", turnId, createdAt: new Date().toISOString() } });
const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const elapsed = () => host.textContent?.match(/\(\d+s\)/)?.[0];
const row = (message: Message) => frame({ kind: "message", threadId: "t1", message });

async function mount(messages: Message[] = [], busy = false, older?: Promise<{ messages: Message[]; hasMore: boolean }>, now?: number, turnSteps?: Record<string, LiveStep>, work?: Partial<Bot>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots: [{ ...bot(messages, busy), ...work, hasMore: Boolean(older) }, { ...bot([], false), id: "b2", threadId: "t2" }], groups: [], computerControl: {}, turnSteps })
    : older && String(url).startsWith("/api/threads/t1/messages?")
      ? Response.json(await older)
      : Response.json({}, { status: 404 })));
  function Probe() {
    store = useStore();
    const current = store.state.bots.find((candidate) => candidate.id === store.state.selectedId);
    return showChat && current ? createElement(ChatView, { bot: current }) : null;
  }
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = () => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await render();
  await frame({ kind: "hello", resumed: false, cursor: "s:0", now });
  expect(store.state.hydrated).toBe(true);
  await frame({ kind: "instances", instances: [{
    instanceId: "inst", driverKind: "codex", displayName: "Engine", snapshot: { state: "available" },
    models: { default: "m", options: [{ id: "m", label: "Model" }] },
  }] });
  await act(async () => store.dispatch({ type: "select", id: "b1" }));
  return render;
}

async function dispatch(createdAt = new Date().toISOString()) {
  const value = { kind: "turn.dispatch", threadId: "t1", createdAt };
  await frame(value);
  await frame({ kind: "bot", bot: { ...bot([], true), messages: undefined } });
  return value;
}

describe("ChatView turn origin", () => {
  it.each(["terminal", "logfile", "multiplexer", "modal"])("follows the selected model in the %s working row and reply", async (skin) => {
    document.documentElement.dataset.skin = skin;
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    const icon = () => host.querySelector('.orbit-ring--hole + .term-blink[aria-hidden="true"] svg[width="15"][height="15"]');
    expect(icon()?.getAttribute("viewBox")).toBe("0 0 256 260");
    await frame({ kind: "instances", instances: [...store.state.instances, {
      ...store.state.instances[0], instanceId: "second", driverKind: "claudeAgent",
    }] });
    const changed = { ...bot([]), messages: undefined, pendingModelSelection: { instanceId: "second", model: "m" } };
    await frame({ kind: "bot", bot: changed });
    expect(icon()?.querySelector("rect")).toBeTruthy();
    await frame({ kind: "runtime", event: { type: "content.delta", threadId: "t1", turnId: "turn-1", streamKind: "assistant_text", delta: "Checking the preview. " } });
    await advance(500);
    expect(icon()?.closest(".turn-mascot-docked")).toBeTruthy();
    expect(icon()?.querySelector("rect")).toBeTruthy();
    await frame({ kind: "bot", bot: { ...changed, pendingModelSelection: null } });
    expect(icon()?.getAttribute("viewBox")).toBe("0 0 256 260");
  });

  it("a queued join during setup keeps the elapsed origin", async () => {
    await mount();
    await dispatch();
    await row(user);
    await advance(900);
    await row({ ...user, id: "u2", parentId: "u1", at: Date.now(), queueId: "q1", steered: true });
    await advance(2300);
    expect(elapsed()).toBe("(3s)");
  });

  it("an accepted steer keeps the elapsed origin", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(1800);
    await row({ ...user, id: "u2", parentId: "u1", at: Date.now(), steered: true });
    await advance(1400);
    expect(elapsed()).toBe("(3s)");
  });

  it("the count starts at dispatch before the row lands", async () => {
    await mount();
    await dispatch();
    await advance(3200);
    expect(elapsed()).toBe("(3s)");
    await row({ ...user, at: Date.now() });
    expect(elapsed()).toBe("(3s)");
  });

  it("a drained queued message starts a new origin", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(3200);
    await runtime("turn.completed");
    await row({ ...user, id: "drain", parentId: "u1", at: Date.now(), queueId: "q1" });
    await dispatch();
    await runtime("turn.started", "turn-2");
    await advance(1800);
    expect(elapsed()).toBeUndefined();
    await advance(2000);
    expect(elapsed()).toBe("(3s)");
    expect(store.turnOrigin("t1")).toBe(103_200);
  });

  it("starts a new provider turn without borrowing the previous prompt's time", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(42_000);
    await runtime("turn.completed");
    await runtime("turn.started", "turn-2");
    await advance(2000);
    expect(elapsed()).toBeUndefined();
    await advance(1000);
    expect(elapsed()).toBe("(3s)");
  });

  it("resets on a replacement start even if the previous completion never arrived", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(42_000);
    await runtime("turn.started", "turn-2");
    await advance(2000);
    expect(elapsed()).toBeUndefined();
    await advance(1000);
    expect(elapsed()).toBe("(3s)");
  });

  it.each([
    { type: "item.started", itemType: "tool" },
    { type: "item.completed", itemType: "tool" },
    { type: "content.delta", streamKind: "assistant_text", delta: "working" },
    { type: "item.completed", itemType: "assistant_text", text: "working" },
  ])("counts on through a turn step $type $streamKind", async (step) => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    const send = (turnId: string) => frame({ kind: "runtime", event: { ...step, threadId: "t1", turnId } });
    await advance(42_000);
    await send("turn-1");
    await advance(2000);
    await send("old-turn");
    await runtime("thread.token-usage.updated");
    expect(elapsed()).toBe("(44s)");
    await advance(1000);
    expect(elapsed()).toBe("(45s)");
  });

  type Sign = { type: string; itemType?: string; streamKind?: string; itemId?: string; delta?: string; text?: string; ok?: boolean; tokens?: number | null };
  const event = (value: Sign) => frame({ kind: "runtime", event: { threadId: "t1", turnId: "turn-1", createdAt: new Date().toISOString(), ...value } });
  const text = { type: "content.delta", streamKind: "assistant_text", delta: "word " };

  it.each([
    ["thinking pings", { type: "item.updated", itemType: "reasoning", tokens: 50 }],
    ["thinking text", { type: "content.delta", streamKind: "reasoning_text", delta: "hmm" }],
    ["tool progress", { type: "item.updated", itemType: "tool", itemId: "cmd", tokens: null }],
    ["answer text", text],
  ])("a minute of %s every second never restarts the count", async (_name, sign) => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await event({ type: "item.started", itemType: "tool", itemId: "cmd" });
    if (sign === text) await event(sign);
    const shown: Array<string | undefined> = [];
    for (let s = 1; s < 60; s++) {
      await advance(1000);
      await event(sign);
      shown.push(elapsed());
    }
    expect(shown).toEqual(Array.from({ length: 59 }, (_, at) => at < 2 ? undefined : `(${at + 1}s)`));
  });

  it("counts straight through each tool and each piece of the answer", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    const tool = { itemType: "tool", itemId: "cmd", ok: true };
    for (const [at, value] of [text, { type: "item.completed", itemType: "assistant_text", text: "word " }, text, { ...tool, type: "item.started" }, { ...tool, type: "item.completed" }, text].entries()) {
      await advance(5000);
      expect(elapsed()).toBe(`(${(at + 1) * 5}s)`);
      await event(value);
      expect(elapsed()).toBe(`(${(at + 1) * 5}s)`);
    }
  });

  it.each([
    ["the model's wait after a long tool", false],
    ["the answer", true],
  ])("a reload in the middle of %s shows the turn's time", async (_name, writing) => {
    await mount([
      { ...user, at: 60_000 },
      { ...user, id: "tool", parentId: "u1", at: 70_000, role: "bot", kind: "activity", tool: { name: "Shell", ok: true } },
    ], true, undefined, undefined, { t1: { at: 88_000, writing } });
    expect(elapsed()).toBe("(40s)");
    await advance(1400);
    await event(writing ? text : { type: "item.updated", itemType: "reasoning", tokens: 50 });
    expect(elapsed()).toBe("(41s)");
    await event(writing ? { type: "item.completed", itemType: "assistant_text", text: "word " } : text);
    expect(elapsed()).toBe("(41s)");
  });

  it("remount, chat switch and arriving text keep the origin", async () => {
    const render = await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(3200);
    showChat = false;
    await render();
    showChat = true;
    await render();
    expect(elapsed()).toBe("(3s)");
    await act(async () => store.dispatch({ type: "select", id: "b2" }));
    await advance(1000);
    await act(async () => store.dispatch({ type: "select", id: "b1" }));
    expect(elapsed()).toBe("(4s)");
    await frame({ kind: "runtime", event: { type: "content.delta", threadId: "t1", turnId: "turn-1", streamKind: "assistant_text", delta: "Checking the preview. " } });
    await advance(500);
    expect(host.querySelector("[data-turn-mascot]")).not.toBeNull();
    expect(elapsed()).toBe("(4s)");
    expect(store.turnOrigin("t1")).toBe(100_000);
  });

  it("SSE reconnect with the same row keeps the origin", async () => {
    await mount();
    const dispatchFrame = await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(2200);
    await frame({ kind: "hello", resumed: true, cursor: "s:2" });
    await frame(dispatchFrame);
    await row(user);
    await runtime("turn.started");
    await advance(1000);
    expect(elapsed()).toBe("(3s)");
  });

  it.each([0, 60_000, -60_000])("counts on over a missed tool start across reconnect with server offset %i", async (offset) => {
    await mount([{ ...user, at: user.at + offset }], true, undefined, Date.now() + offset);
    await step({ type: "turn.started", createdAt: iso(Date.now() + offset) }, "s:1");
    await advance(45_000);
    await frame({ kind: "hello", resumed: true, cursor: "s:2", now: Date.now() + offset });
    await step({ ...tool, createdAt: iso(105_000 + offset) }, "s:2");
    expect(elapsed()).toBe("(45s)");
    await advance(1000);
    expect(elapsed()).toBe("(46s)");
    await step({ ...tool, type: "item.completed", eventId: "done", createdAt: iso(Date.now() + offset) }, "s:3");
    await advance(1000);
    expect(elapsed()).toBe("(47s)");
  });

  it("keeps the dispatch time when dispatch and provider start also arrive on resume", async () => {
    await mount();
    await advance(45_000);
    await frame({ kind: "hello", resumed: true, cursor: "s:2", now: Date.now() });
    await frame({ kind: "turn.dispatch", threadId: "t1", createdAt: iso(100_000) }, "s:1");
    await step({ type: "turn.started", createdAt: iso(101_000) }, "s:2");
    await step({ ...tool, createdAt: iso(105_000) }, "s:3");
    expect(store.turnOrigin("t1")).toBe(100_000);
  });

  it("keeps the turn's start through delayed deltas and duplicate starts, and a new turn brings its own", async () => {
    await mount([user], true);
    await runtime("turn.started");
    await advance(45_000);
    await step({ type: "content.delta", streamKind: "assistant_text", delta: "checking", createdAt: iso(123_000) }, "s:2");
    await step({ ...tool, createdAt: iso(105_000) }, "s:3");
    await runtime("turn.started");
    expect(store.turnOrigin("t1")).toBe(100_000);
    await step({ type: "turn.started", turnId: "turn-2", createdAt: iso(140_000) }, "s:4");
    await step({ ...tool, createdAt: iso(144_000) }, "s:5");
    expect(store.turnOrigin("t1")).toBe(140_000);
  });

  it("counts on through undated and future steps", async () => {
    await mount([user], true);
    await runtime("turn.started");
    await advance(45_000);
    await frame({ kind: "hello", resumed: true, cursor: "s:3", now: Date.now() });
    await step(tool, "s:2");
    await step({ ...tool, createdAt: "invalid" }, "s:4");
    await step({ ...tool, type: "item.completed", eventId: "update", createdAt: iso(Date.now() + 5000) }, "s:6");
    await advance(3000);
    expect(elapsed()).toBe("(48s)");
  });

  it("uses the server clock for a busy snapshot when the phone is behind", async () => {
    await mount([
      { ...user, at: 110_000 },
      { ...user, id: "tool", parentId: "u1", at: 120_000, role: "bot", kind: "activity", tool: { name: "Shell" } },
    ], true, undefined, 160_000);
    expect(elapsed()).toBe("(50s)");
  });

  it.each([120_000, -120_000])("shows the same time with this device's clock %i ms off, and a late heartbeat never turns it back", async (off) => {
    await mount([{ ...user, at: 70_000 - off }], true, undefined, 100_000 - off);
    expect(elapsed()).toBe("(30s)");
    await advance(15_000);
    await frame({ kind: "ping", now: Date.now() - off - 4000 });
    await advance(1000);
    expect(elapsed()).toBe("(46s)");
  });

  it("a reload counts a turn nobody typed for from the start its PC names", async () => {
    await mount([{ ...user, at: 10_000 }], true, undefined, undefined, undefined, { workingThreadId: "t1", workingSince: 80_000 });
    expect(elapsed()).toBe("(20s)");
  });

  it("an account switch in the middle of the work goes on with its time", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(20_000);
    await runtime("turn.completed");
    await frame({ kind: "turn.dispatch", threadId: "t1", createdAt: iso(Date.now()) });
    await frame({ kind: "bot", bot: { ...bot([], true), messages: undefined, workingThreadId: "t1", workingSince: 100_000 } });
    await advance(1000);
    expect(elapsed()).toBe("(21s)");
  });

  it("a viewer behind the server clock never holds 0", async () => {
    await mount();
    await dispatch(new Date(Date.now() + 3000).toISOString());
    await row({ ...user, at: Date.now() + 3000 });
    await advance(3200);
    expect(elapsed()).toBe("(3s)");
  });

  it("hydration counts from the prompt, past tools and later steers", async () => {
    await mount([
      { ...user, at: 90_000 },
      { ...user, id: "tool", parentId: "u1", at: 95_000, role: "bot", kind: "activity", tool: { name: "Read", ok: true } },
      { ...user, id: "join", parentId: "tool", at: 99_000, steered: true },
    ], true);
    expect(elapsed()).toBe("(10s)");
    expect(store.turnOrigin("t1")).toBe(90_000);
  });

  it("a reload with a future row starts from its first observation", async () => {
    await mount([{ ...user, at: 103_000 }], true);
    expect(elapsed()).toBeUndefined();
    await advance(3200);
    expect(elapsed()).toBe("(3s)");
  });

  it("recovers the elapsed origin when prompt paging loads an older user row", async () => {
    let resolve!: (page: { messages: Message[]; hasMore: boolean }) => void;
    const older = new Promise<{ messages: Message[]; hasMore: boolean }>((done) => { resolve = done; });
    const messages: Message[] = Array.from({ length: 200 }, (_, index) => ({
      id: `tool-${index}`, parentId: index ? `tool-${index - 1}` : "u1", at: 95_000 + index,
      role: "bot", kind: "activity", tool: { name: "Read", ok: true },
    }));
    await mount(messages, true, older);
    expect(store.turnOrigin("t1")).toBe(100_000);
    await advance(1200);
    await act(async () => resolve({ messages: [{ ...user, at: 90_000 }], hasMore: false }));
    expect(store.state.bots[0].messages[0].id).toBe("u1");
    expect(store.turnOrigin("t1")).toBe(90_000);
    await advance(1000);
    expect(elapsed()).toBe("(12s)");
  });

  it("a send after a finished turn shows no clock until it dispatches", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(4200);
    await runtime("turn.completed");
    await frame({ kind: "bot", bot: { ...bot([], false), messages: undefined } });
    await advance(9000);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    await act(async () => store.dispatch({ type: "send", botId: "b1", text: "Again", sendId: "s2" }));
    expect(host.querySelector("[data-turn-mascot]")).not.toBeNull();
    expect(elapsed()).toBeUndefined();
    await dispatch();
    expect(elapsed()).toBeUndefined();
    await advance(3000);
    expect(elapsed()).toBe("(3s)");
  });

  it("noReply shows no timer", async () => {
    await mount();
    await dispatch();
    await row(user);
    await runtime("turn.started");
    await advance(120_000);
    expect(host.textContent).toContain("hasn't replied in 2");
    expect(elapsed()).toBeUndefined();
  });
});
