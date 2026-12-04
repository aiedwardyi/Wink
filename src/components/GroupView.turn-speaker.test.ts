// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const member = (id: string, name: string, color: Bot["color"]): Bot => ({
  id, threadId: `t-${id}`, name, title: "", description: "", notifications: false,
  color, unread: false, busy: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
});
const bots = [member("b1", "Wink", "blue"), member("b2", "NBS", "green")];
const line = (id: string, text: string, sendId?: string): Message => ({ id, at: 90_000, role: "user", kind: "text", text, sendId });
const room: Group = {
  id: "g1", threadId: "gt", name: "Room", memberIds: ["b1", "b2"], defaultResponder: { kind: "member", botId: "b1" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages: [line("u1", "hello")],
};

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
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

type Frame = { kind: "hello"; resumed: boolean; cursor: string } | { kind: "message"; threadId: string; message: Message } | { kind: "group"; group: Partial<Group> };
const frame = (value: Frame) => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }));
async function mount() {
  // the send POST never answers, so the room waits to hear who took the turn
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots, groups: [room], computerControl: {} })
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
  await act(async () => store.dispatch({ type: "select", id: "g1" }));
}

const faces: string[] = [];
let watch: MutationObserver | undefined;
const record = () => {
  for (const img of host.querySelectorAll("[data-turn-mascot] img")) {
    const alt = img.getAttribute("alt") ?? "";
    if (faces.at(-1) !== alt) faces.push(alt);
  }
};
const send = async (text: string) => {
  faces.length = 0;
  watch = new MutationObserver(record);
  watch.observe(host, { subtree: true, childList: true, attributes: true });
  await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text, sendId: "s1" }));
  record();
};

afterEach(() => watch?.disconnect());

describe("GroupView working indicator before the room names who answers", () => {
  it("shows the tagged member from the first frame", async () => {
    await mount();
    await send("@NBS hi");
    expect(faces).toEqual(["NBS avatar"]);
  });

  it("shows no member for an untagged line until the room names one", async () => {
    await mount();
    await send("hi");
    expect(faces).toEqual(["Room avatar"]);
    await frame({ kind: "group", group: { id: "g1", threadId: "gt", busyBotId: "b1" } });
    record();
    expect(faces).toEqual(["Room avatar", "Wink avatar"]);
  });
});
