// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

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

const bot = (id: string, name: string): Bot => ({
  id, threadId: `t-${id}`, name, title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
});
const bots = [bot("a", "Atlas"), bot("b", "Bolt"), bot("c", "Cleo")];
const reply = (id: string, from: Bot, text: string, extra: Partial<Message> = {}): Message => ({
  id, at: 2, role: "bot", kind: "text", text, from: { botId: from.id, name: from.name, color: from.color }, turnLineId: "q", ...extra,
});
const question: Message = { id: "q", at: 1, role: "user", kind: "text", text: "@Atlas @Bolt train or bus?" };
const verdict: Message["verdict"] = {
  eligibleIds: ["a", "b"],
  answers: [{ id: "Train", decision: "Train", reason: "It gets there sooner." }],
  votes: [{ respondentId: "a", answerId: "Train" }, { respondentId: "b", answerId: "Train" }],
};

let host: HTMLDivElement;
let unmount: (() => Promise<void>) | undefined;
const frame = (value: object) => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(group: Partial<Group>) {
  const room = {
    id: "g1", threadId: "gt", name: "Room", memberIds: ["a", "b", "c"], defaultResponder: { kind: "everyone" }, bulletin: "",
    unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId: null, messages: [], ...group,
  } as Group;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots, groups: [room], computerControl: {} })
    : String(url).includes("/messages") ? new Promise<Response>(() => {}) : Response.json({}, { status: 404 })));
  let store!: ReturnType<typeof useStore>;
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
  await act(async () => store.dispatch({ type: "select", id: "g1" }));
}

it("shows one verdict under the last reply and keeps both replies and settled rows", async () => {
  await mount({ messages: [question, reply("r1", bots[0]!, "Train, by an hour"), reply("r2", bots[1]!, "Train, less walking", { verdict })] });
  expect(host.textContent?.match(/100% agree/g)).toHaveLength(1);
  expect(host.querySelector('[data-mid="r2"]')?.lastElementChild?.textContent).toContain("100% agree");
  expect(host.textContent).toContain("Train, by an hour");
  expect(host.textContent).toContain("Train, less walking");
  expect(host.querySelector('[data-mid="r1"]')?.hasAttribute("data-settled")).toBe(true);
  expect(host.querySelector('[data-mid="r2"]')?.hasAttribute("data-settled")).toBe(false);
});

const delta = (slot: string, text: string) => frame({ kind: "runtime", event: { type: "content.delta", threadId: slot, turnId: slot, streamKind: "assistant_text", delta: text } });

const working = (name: string) => [...host.querySelectorAll(".turn-presence")].filter((row) => row.textContent?.includes(`${name} is working`)).length;
const replying = (...ids: string[]) => ids.map((id) => ({ id, since: 2, slot: `room-reply-${id}` }));

it("shows every bot at work in one row while more than one works, also once its text runs", async () => {
  await mount({ messages: [question], busyBotId: "a", working: true, replying: replying("a", "b", "c") });
  expect(["Atlas", "Bolt", "Cleo"].map(working)).toEqual([1, 1, 1]);
  expect(host.textContent).not.toContain("Preparing");

  await delta("room-reply-a", "Train so far.\n\n");
  await delta("room-reply-b", "Bus so far.\n\n");
  await act(() => vi.waitFor(() => {
    expect(host.querySelector('[data-mid="room-reply-a"]')?.textContent).toContain("Train so far");
    expect(host.querySelector('[data-mid="room-reply-b"]')?.textContent).toContain("Bus so far");
  }));
  expect(["Atlas", "Bolt", "Cleo"].map(working)).toEqual([1, 1, 1]);

  await frame({ kind: "message", threadId: "gt", message: reply("r1", bots[0]!, "Train so far. Done.", { roomReplyId: "a" }) });
  expect(host.querySelector('[data-mid="room-reply-a"]')).toBeNull();
  expect(host.querySelector('[data-mid="r1"]')?.textContent).toContain("Train so far. Done.");
  expect(host.querySelector('[data-mid="room-reply-b"]')?.textContent).toContain("Bus so far");
  expect(host.textContent).not.toContain("Verdict");
});

it("shows the one bot at work once: its face until its text runs, then its text", async () => {
  await mount({ messages: [question], busyBotId: "a", working: true, replying: replying("a") });
  expect(working("Atlas")).toBe(1);

  await delta("room-reply-a", "Train so far.\n\n");
  await act(() => vi.waitFor(() => expect(host.querySelector('[data-mid="room-reply-a"]')?.textContent).toContain("Train so far")));
  expect(working("Atlas")).toBe(0);
});
