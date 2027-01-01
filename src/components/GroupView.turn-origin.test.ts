// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LiveStep } from "../../shared/turn-step";
import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { GroupView } from "./GroupView";

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = (busy = false): Bot => ({
  id: "b1", threadId: "t1", name: "Atlas", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy, activity: busy ? "working" : undefined, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
});
const room = (busyBotId: string | null, messages: Message[] = []): Group => ({
  id: "g1", threadId: "gt", name: "Room", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId, messages,
});
const line = (id: string, at: number): Message => ({ id, at, role: "user", kind: "text", text: id });

let store: ReturnType<typeof useStore>;
let host: HTMLDivElement;
let unmount: (() => Promise<void>) | undefined;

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

const frame = (value: object) => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }));
const runtime = (type: string, turnId: string) => frame({ kind: "runtime", event: { type, threadId: "gt", turnId, createdAt: new Date().toISOString() } });
const runtimeOn = (threadId: string, type: string, turnId: string) => frame({ kind: "runtime", event: { type, threadId, turnId, createdAt: new Date().toISOString() } });
const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const elapsed = () => host.textContent?.match(/\(\d+s\)/)?.[0];
const busy = (busyBotId: string | null) => frame({ kind: "group", group: { ...room(busyBotId), messages: undefined } });
const dispatch = async () => {
  await frame({ kind: "turn.dispatch", threadId: "gt", createdAt: new Date().toISOString() });
  await busy("b1");
};

async function mount(bots: Bot[] = [bot()], groups: Group[] = [room(null)], turnSteps?: Record<string, LiveStep>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots, groups, computerControl: {}, turnSteps })
    : String(url).includes("/messages")
      ? new Promise<Response>(() => {})
      : Response.json({}, { status: 404 })));
  function Probe() {
    store = useStore();
    const current = store.state.groups.find((candidate) => candidate.id === store.state.selectedId);
    return current ? createElement(GroupView, { group: current }) : null;
  }
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await frame({ kind: "hello", resumed: false, cursor: "s:0" });
  await frame({ kind: "instances", instances: [{
    instanceId: "inst", driverKind: "codex", displayName: "Engine", snapshot: { state: "available" },
    models: { default: "m", options: [{ id: "m", label: "Model" }] },
  }] });
  await act(async () => store.dispatch({ type: "select", id: "g1" }));
}

describe("GroupView turn origin", () => {
  it("uses the responding member's provider for the terminal working mark", async () => {
    await mount([{ ...bot(true), workingThreadId: "gt" }], [room("b1", [line("u1", 90_000)])]);
    expect(host.querySelector(".term-blink svg")?.getAttribute("viewBox")).toBe("0 0 256 260");
  });

  it("shows each remote member's own mark when its model is shared", async () => {
    const peer = { id: "peer", name: "Guest", color: "blue", owner: "guest" };
    const teamBots = [{ ...peer, model: { kind: "claudeAgent", label: "Sonnet" } }, { ...peer, id: "other", name: "Other" }];
    await mount([bot()], [{
      ...room(null),
      hosted: { roomId: "r1" },
      room: { name: "Room", people: [], joins: [], teamBots, working: teamBots.map(({ id }) => ({ id, since: Date.now() })) },
    }]);
    const marks = host.querySelectorAll(".turn-presence .term-blink");
    expect(marks).toHaveLength(2);
    expect(marks[0].querySelector("svg rect")).toBeTruthy();
    expect(marks[1].textContent).toBe("✽");
  });

  it("a new send never shows the previous line's age", async () => {
    await mount();
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "first", sendId: "s1" }));
    await dispatch();
    await frame({ kind: "message", threadId: "gt", message: line("u1", Date.now()) });
    await runtime("turn.started", "turn-1");
    await advance(3200);
    await runtime("turn.completed", "turn-1");
    await busy(null);
    await advance(12_000);
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "second", sendId: "s2" }));
    expect(host.querySelector("[data-turn-mascot]")).not.toBeNull();
    expect(elapsed()).toBeUndefined();
    await dispatch();
    expect(elapsed()).toBeUndefined();
    await frame({ kind: "message", threadId: "gt", message: line("u2", Date.now()) });
    await advance(3200);
    expect(elapsed()).toBe("(3s)");
  });

  const step = (threadId: string, turnId: string, type = "item.started") =>
    frame({ kind: "runtime", event: { type, itemType: "tool", threadId, turnId, itemId: String(Date.now()), createdAt: new Date().toISOString() } });

  it("counts straight through every step of the turn", async () => {
    await mount();
    await dispatch();
    await frame({ kind: "message", threadId: "gt", message: line("u1", Date.now()) });
    await runtime("turn.started", "turn-1");
    await advance(42_000);
    expect(elapsed()).toBe("(42s)");
    await step("gt", "turn-1");
    expect(elapsed()).toBe("(42s)");
    await advance(1000);
    expect(elapsed()).toBe("(43s)");
    await step("gt", "turn-1", "item.completed");
    await advance(3000);
    expect(elapsed()).toBe("(46s)");
    expect(store.turnOrigin("gt")).toBe(100_000);
  });

  it("counts each of two bots answering at once from its own start", async () => {
    const two = [bot(), { ...bot(), id: "b2", threadId: "t2", name: "Nova" }];
    const replying = two.map(({ id }, at) => ({ id, since: 100_000 - at * 5000, slot: `room-reply-${id}` }));
    await mount(two, [{ ...room(null), memberIds: ["b1", "b2"], working: true, replying }]);
    const clocks = () => [...host.querySelectorAll(".turn-presence")].map((row) => row.textContent?.match(/\(\d+s\)/)?.[0]);
    await runtimeOn("room-reply-b1", "turn.started", "turn-1");
    await runtimeOn("room-reply-b2", "turn.started", "turn-2");
    await advance(20_000);
    expect(clocks()).toEqual(["(20s)", "(25s)"]);
    await step("room-reply-b1", "turn-1");
    await advance(5000);
    expect(clocks()).toEqual(["(25s)", "(30s)"]);
    await step("room-reply-b2", "turn-2");
    await advance(1000);
    expect(clocks()).toEqual(["(26s)", "(31s)"]);
  });

  it("counts a teammate's bot straight through the steps its PC reports", async () => {
    const peer = { id: "peer", name: "Guest", color: "blue", owner: "guest" };
    await mount([bot()], [{
      ...room(null),
      hosted: { roomId: "r1" },
      room: { name: "Room", people: [], joins: [], teamBots: [peer], working: [{ id: "peer", since: 60_000 }] },
    }]);
    expect(elapsed()).toBe("(40s)");
    await frame({ kind: "room.step", roomId: "r1", id: "peer", at: Date.now() });
    await advance(4000);
    expect(elapsed()).toBe("(44s)");
  });

  it("a reload mid-turn counts from the prompt, not from a bot's last step", async () => {
    const said = (id: string, botId: string, at: number): Message => ({ id, at, role: "bot", kind: "activity", text: "", tool: { name: "Read" }, from: { botId, name: botId, color: "blue" } });
    await mount([{ ...bot(true), workingThreadId: "gt" }], [room("b1", [line("u1", 60_000), said("s1", "b1", 93_000), said("s2", "peer", 98_000)])]);
    expect(elapsed()).toBe("(40s)");
  });

  it("a reload mid-answer counts each bot from its own start, in a serial and a side-by-side turn", async () => {
    const steps = { gt: { at: 94_000, writing: true }, "room-reply-b2": { at: 81_000, writing: true } };
    const nova = { ...bot(), id: "b2", threadId: "t2", name: "Nova" };
    await mount([{ ...bot(true), workingThreadId: "gt" }, nova], [{ ...room("b1", [line("u1", 60_000)]), memberIds: ["b1", "b2"], replying: [{ id: "b2", since: 70_000, slot: "room-reply-b2" }] }], steps);
    expect([...host.querySelectorAll(".turn-presence")].map((row) => row.textContent?.match(/\(\d+s\)/)?.[0])).toEqual(["(40s)", "(30s)"]);
  });

  it("the next bot on the same line begins at zero, and a wait for usage goes on with its time", async () => {
    const turn = { lineId: "u1", at: 95_000 };
    await mount([{ ...bot(true), workingThreadId: "gt" }], [{ ...room("b1", [line("u1", 50_000)]), mainTurn: turn }]);
    expect(elapsed()).toBe("(5s)");
    await runtime("turn.started", "turn-1");
    await advance(10_000);
    await runtime("turn.completed", "turn-1");
    await frame({ kind: "group", group: { ...room("b1"), messages: undefined, mainTurn: turn } });
    await runtime("turn.started", "turn-2");
    await advance(1000);
    expect(elapsed()).toBe("(16s)");
  });

  it("a reload mid-turn counts from the room's prompt", async () => {
    await mount([{ ...bot(true), workingThreadId: "gt" }], [room("b1", [line("u1", 90_000)])]);
    expect(elapsed()).toBe("(10s)");
  });
});
