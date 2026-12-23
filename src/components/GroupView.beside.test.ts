// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { localActivity } from "@/lib/activity-pages";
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

const bot = (id: string, name: string, busy = false): Bot => ({
  id, threadId: `t-${id}`, name, title: "", description: "", notifications: false,
  color: "blue", unread: false, busy, activity: busy ? "working" : undefined, workingThreadId: busy ? "gt" : undefined, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
});
const from = (id: string, name: string) => ({ botId: id, name, color: "blue" as const });
const line = (id: string, at: number, text = id): Message => ({ id, at, role: "user", kind: "text", text });
const long = line("u1", 10_000, "@Atlas edit the video");
const quick = line("u2", 95_000, "@Bolt quickly make me an avatar");
const slot = "room-reply-r1";
// Atlas holds the main chat since a long time, Bolt has just started beside it
const both = { busyBotId: "a", working: true, replying: [{ id: "b", since: 97_000, slot, lineId: "u2", beside: true }], mainTurn: { lineId: "u1", at: 10_000 } };
const alone = { ...both, replying: [] };
const room = (extra: Partial<Group>, messages: Message[]): Group => ({
  id: "g1", threadId: "gt", name: "Room", memberIds: ["a", "b"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId: null, messages, ...extra,
});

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

const frame = <T,>(value: T) => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }));
const group = (extra: Partial<Group>) => frame({ kind: "group", group: { ...room(extra, []), messages: undefined } });
const row = (message: Message) => frame({ kind: "message", threadId: "gt", message });
const delta = (threadId: string, text: string) => frame({ kind: "runtime", event: { type: "content.delta", threadId, turnId: `turn-${threadId}`, streamKind: "assistant_text", delta: text, createdAt: new Date().toISOString() } });
const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const working = () => [...host.querySelectorAll(".turn-presence")].map((each) => each.textContent ?? "").filter((text) => text.includes("is working"));

async function mount(groups: Group[], bots: Bot[] = [bot("a", "Atlas", true), bot("b", "Bolt", true)]) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots, groups, computerControl: {} })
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

it("shows both bots with their own clock after a reload, and leaves the first alone when the second is done", async () => {
  await mount([room(both, [long, quick])]);
  expect(working()).toEqual([expect.stringMatching(/Atlas is working.*\(1m 30s\)/), expect.stringMatching(/Bolt is working.*\(3s\)/)]);

  await row({ id: "b1", at: 101_000, role: "bot", kind: "text", text: "Here is your avatar.", from: from("b", "Bolt"), turnLineId: "u2", roomReplyId: "r1", turnEnd: true });
  await group(alone);
  await advance(2000);
  expect(host.textContent).toContain("Here is your avatar.");
  expect(working()).toEqual([]);
  const left = [...host.querySelectorAll(".turn-presence")].map((each) => each.textContent ?? "");
  expect(left).toHaveLength(1);
  expect(left[0]).toContain("(1m 32s)");
});

it("keeps the first bot's live text whole while the second starts, works and answers", async () => {
  await mount([room({ ...alone, mainTurn: null }, [long])]);
  await delta("gt", "Cutting the first scene.\n\n");
  await advance(1500);
  await row(quick);
  await group(both);
  await delta("gt", "Cutting the second scene.\n\n");
  await delta(slot, "Drawing it now.\n\n");
  await advance(1500);
  expect(host.textContent).toContain("Drawing it now.");
  // each counts the step it is on: Bolt's text began 4 s ago, and a tool Atlas starts then moves only its own clock
  await advance(2500);
  await frame({ kind: "runtime", event: { type: "item.started", itemType: "tool", itemId: "cut", threadId: "gt", turnId: "turn-gt", title: "Cut", createdAt: new Date().toISOString() } });
  const clock = (name: string) => working().find((text) => text.includes(`${name} is working`))?.match(/\(\d+s\)/)?.[0];
  expect(clock("Bolt")).toBe("(4s)");
  expect(clock("Atlas")).toBeUndefined();
  await advance(3000);
  expect(clock("Bolt")).toBe("(7s)");
  await row({ id: "b1", at: 101_000, role: "bot", kind: "text", text: "Here is your avatar.", from: from("b", "Bolt"), turnLineId: "u2", roomReplyId: "r1", turnEnd: true });
  await group(alone);
  await delta("gt", "Cutting the third scene.\n\n");
  await advance(1500);
  for (const scene of ["first", "second", "third"]) expect(host.textContent).toContain(`Cutting the ${scene} scene.`);
  expect(host.textContent).not.toContain("Drawing it now.");
});

it("offers Retry for a bot that failed while another still works", async () => {
  const failed: Message = { id: "e1", at: 99_000, role: "bot", kind: "activity", from: from("b", "Bolt"), turnLineId: "u2", tool: { name: "error: could not reach the model", ok: false } };
  await mount([room(alone, [long, quick, failed])]);
  const retry = () => [...host.querySelectorAll("button")].some((button) => /retry|try again/i.test(`${button.textContent} ${button.getAttribute("aria-label")}`));
  expect(retry()).toBe(true);
  await group(both);
  expect(retry()).toBe(false);
});

it("locks a bot's choices only while that bot works", async () => {
  const choice: Message = { id: "b1", at: 99_000, role: "bot", kind: "text", from: from("b", "Bolt"), turnLineId: "u2", roomReplyId: "r1", text: "Which style do you want?\n\n1. Round\n2. Square" };
  await mount([room(alone, [long, quick, choice])]);
  const round = () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Round"))!;
  expect(round().disabled).toBe(false);
  await group(both);
  expect(round().disabled).toBe(true);
});

it("ties each bot's job in Activity to the line it answers", () => {
  const seen = localActivity(room(both, [long, quick]), { me: { id: "host" }, bots: [], people: [], host: "Ada", working: [{ id: "a", since: 10_000 }, { id: "b", since: 97_000 }] }, "Thinking");
  expect(seen.working.map(({ id, askId }) => [id, askId])).toEqual([["a", "u1"], ["b", "u2"]]);
});

it("draws every bot at work alike while more than one works, live text or not, and one alone as before", async () => {
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-turn-mascot]")].filter((row) => row.textContent);
  const forms = () => rows().map((row) => [row.textContent!.replace(/Atlas|Bolt/g, "Bot").replace(/\d+m? ?\d*s/, "0s"), row.className]);
  await mount([room({ ...alone, mainTurn: null }, [long])]);
  await delta("gt", "Cutting the first scene.\n\n");
  await advance(1500);
  const single = forms();
  expect(single).toHaveLength(1);
  expect(single[0]![0]).toContain("Responding");
  await row(quick);
  await group(both);
  await advance(1500);
  for (const live of [false, true]) {
    if (live) await delta(slot, "Drawing it now.\n\n");
    await advance(3500);
    expect(working()).toHaveLength(2);
    expect(forms()[0]).toEqual(forms()[1]);
  }
  await group(alone);
  await advance(2000);
  expect(forms().map(([text, ...form]) => [text!.replace("(0s)", ""), ...form])).toEqual(single);
});
