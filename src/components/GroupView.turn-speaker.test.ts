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

type Frame = { kind: "hello"; resumed: boolean; cursor: string } | { kind: "message"; threadId: string; message: Message } | { kind: "group"; group: Partial<Group> } | { kind: "group.send.idle"; threadId: string; sendId: string };
const frame = (value: Frame) => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }));
async function mount(group: Group = room, roster: Bot[] = bots) {
  // the send POST never answers, so the room waits to hear who took the turn
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots: roster, groups: [group], computerControl: {} })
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
let sends = 0;
let watch: MutationObserver | undefined;
const record = () => {
  for (const img of host.querySelectorAll("[data-turn-mascot] img")) {
    const alt = img.getAttribute("alt") ?? "";
    if (faces.at(-1) !== alt) faces.push(alt);
  }
};
const send = async (text: string, mentionIds?: string[]) => {
  faces.length = 0;
  watch = new MutationObserver(record);
  watch.observe(host, { subtree: true, childList: true, attributes: true });
  await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text, sendId: `s${++sends}`, mentionIds }));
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

  it("shows no bot for a person whose name starts with a bot's", async () => {
    const people = [{ id: "p1", name: "Wink Lee" }, { id: "p2", name: "Wink 2" }];
    await mount({ ...room, hosted: { roomId: "r1" }, room: { name: "Room", people, joins: [] } });
    await send("@Wink Lee hello");
    expect(faces).toEqual(["Room avatar"]);
    await send("@Wink 2 hello");
    expect(faces).toEqual(["Room avatar"]);
    await send("@Wink Lee @NBS hello");
    expect(faces).toEqual(["NBS avatar"]);
  });

  it("shows a teammate's tagged bot", async () => {
    const teamBots = [{ id: "tb1", name: "Scout", color: "purple", owner: "p1" }];
    await mount({ ...room, hosted: { roomId: "r1" }, room: { name: "Room", people: [{ id: "p1", name: "Sam" }], joins: [], teamBots } });
    await send("@Scout hello");
    expect(faces).toEqual(["Scout avatar"]);
  });

  it("shows no teammate's bot for the host's own name that starts with it", async () => {
    const teamBots = [{ id: "tb1", name: "Scout", color: "purple", owner: "p1" }];
    await mount({ ...room, memberIds: ["b1"], hosted: { roomId: "r1" }, room: { name: "Room", host: "Scout Lee", people: [{ id: "p1", name: "Sam" }], joins: [], teamBots } }, [member("b1", "Juno", "blue")]);
    await send("@Scout Lee @Juno check the dates");
    expect(faces).toEqual(["Juno avatar"]);
  });

  it("keeps a teammate's tagged bot from the host's idle until its PC reports it working", async () => {
    const teamBots = [{ id: "tb1", name: "Scout", color: "purple", owner: "p1" }];
    const shared = { name: "Room", people: [{ id: "p1", name: "Sam" }], joins: [], teamBots, online: ["p1"] };
    await mount({ ...room, hosted: { roomId: "r1" }, room: shared });
    await send("@Scout hello");
    await frame({ kind: "message", threadId: "gt", message: line("m1", "@Scout hello", `s${sends}`) });
    await frame({ kind: "group.send.idle", threadId: "gt", sendId: `s${sends}` });
    await act(async () => vi.advanceTimersByTime(1_000));
    record();
    expect(host.querySelectorAll("[data-turn-mascot] img")).toHaveLength(1);
    await frame({ kind: "group", group: { id: "g1", threadId: "gt", room: { ...shared, working: [{ id: "tb1", since: 100_000 }] } } });
    await act(async () => vi.advanceTimersByTime(1_000));
    record();
    expect(faces).toEqual(["Scout avatar"]);
    expect(host.querySelectorAll("[data-turn-mascot] img")).toHaveLength(1);
  });

  it("drops a teammate's tagged bot at the host's idle while its PC is off", async () => {
    const teamBots = [{ id: "tb1", name: "Scout", color: "purple", owner: "p1" }];
    await mount({ ...room, hosted: { roomId: "r1" }, room: { name: "Room", people: [{ id: "p1", name: "Sam" }], joins: [], teamBots } });
    await send("@Scout hello");
    expect(faces).toEqual(["Scout avatar"]);
    await frame({ kind: "message", threadId: "gt", message: line("m1", "@Scout hello", `s${sends}`) });
    await frame({ kind: "group.send.idle", threadId: "gt", sendId: `s${sends}` });
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(host.querySelectorAll("[data-turn-mascot] img")).toHaveLength(0);
  });

  it("shows the bot picked from the mention menu over a same-named one", async () => {
    await mount({ ...room, memberIds: ["b1", "b2"] }, [member("b1", "Nbs", "blue"), member("b2", "NBS", "green")]);
    await send("@NBS hello", ["b2"]);
    expect(faces).toEqual(["NBS avatar"]);
  });
});
