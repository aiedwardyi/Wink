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

type Frame = { kind: "hello"; resumed: boolean; cursor: string } | { kind: "message"; threadId: string; message: Message } | { kind: "bot"; bot: Pick<Bot, "id" | "busy" | "workingThreadId"> } | { kind: "group"; group: Partial<Group> } | { kind: "group.send.idle"; threadId: string; sendId: string } | { kind: "runtime"; event: { type: "turn.started" | "turn.completed"; threadId: string; turnId: string } };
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
  watch?.disconnect();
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

  it("shows no member for an untagged line in a mentions-only room", async () => {
    await mount({ ...room, defaultResponder: { kind: "mentions" } });
    await send("hi");
    expect(faces).toEqual(["Room avatar"]);
    await frame({ kind: "group", group: { id: "g1", threadId: "gt", busyBotId: "b1" } });
    record();
    expect(faces).toEqual(["Room avatar", "Wink avatar"]);
  });

  it("starts repeated everyone rounds on the first responder and changes only at the handoff", async () => {
    await mount({ ...room, defaultResponder: { kind: "everyone" } });
    const busy = (busyBotId: string | null) => frame({ kind: "group", group: { id: room.id, busyBotId, working: Boolean(busyBotId) } });
    const runtime = (type: "turn.started" | "turn.completed", member: string) => frame({ kind: "runtime", event: { type, threadId: room.threadId, turnId: `${sends}-${member}` } });
    for (const text of ["check the title", "check the date"]) {
      await send(text);
      expect(faces).toEqual(["Wink avatar"]);
      await frame({ kind: "message", threadId: room.threadId, message: line(`u${sends + 1}`, text, `s${sends}`) });
      record();
      expect(faces).toEqual(["Wink avatar"]);
      await busy("b1");
      await runtime("turn.started", "b1");
      record();
      expect(faces).toEqual(["Wink avatar"]);
      await runtime("turn.completed", "b1");
      await busy("b2");
      await runtime("turn.started", "b2");
      record();
      expect(faces).toEqual(["Wink avatar", "NBS avatar"]);
      await runtime("turn.completed", "b2");
      await busy(null);
    }
  });

  it("shows the room, not a first member busy in its own chat, until the room names who answers", async () => {
    const roster = [{ ...bots[0]!, busy: true, workingThreadId: "t-b1" }, bots[1]!];
    await mount({ ...room, defaultResponder: { kind: "everyone" } }, roster);
    await send("Check the dates");
    await frame({ kind: "message", threadId: room.threadId, message: line("u2", "Check the dates", `s${sends}`) });
    record();
    expect(faces).toEqual(["Room avatar"]);
    await frame({ kind: "group", group: { id: room.id, busyBotId: "b2", working: true } });
    record();
    expect(faces).toEqual(["Room avatar", "NBS avatar"]);
  });

  it("keeps the room avatar when the first member's personal chat goes idle before the claim", async () => {
    const roster = [{ ...bots[0]!, busy: true, workingThreadId: "t-b1" }, bots[1]!];
    await mount({ ...room, defaultResponder: { kind: "everyone" } }, roster);
    await send("Check the dates");
    await frame({ kind: "message", threadId: room.threadId, message: line("u2", "Check the dates", `s${sends}`) });
    await frame({ kind: "group", group: { id: room.id, working: true } });
    record();
    expect(faces).toEqual(["Room avatar"]);
    await frame({ kind: "bot", bot: { id: "b1", busy: false, workingThreadId: null } });
    record();
    await frame({ kind: "group", group: { id: room.id, busyBotId: "b2", working: true } });
    record();
    expect(faces).toEqual(["Room avatar", "NBS avatar"]);

    await frame({ kind: "group", group: { id: room.id, busyBotId: null, working: false } });
    await send("Check the title");
    expect(faces).toEqual(["Wink avatar"]);
  });

  it.each([
    ["parallel room lane", { kind: "everyone" } as const, "Check the dates", ["Room avatar", "Wink avatar"]],
    ["single responder", { kind: "member", botId: "b1" } as const, "Check the dates", ["Wink avatar"]],
    ["one tagged responder", { kind: "everyone" } as const, "@Wink check the dates", ["Wink avatar"]],
  ])("preserves the avatar order with a busy first member and %s", async (_scenario, defaultResponder, text, expected) => {
    const roster = [{ ...bots[0]!, busy: true, workingThreadId: "t-b1" }, bots[1]!];
    await mount({ ...room, defaultResponder }, roster);
    await send(text);
    await frame({ kind: "message", threadId: room.threadId, message: line("u2", text, `s${sends}`) });
    await frame({ kind: "group", group: { id: room.id, working: true } });
    await frame({ kind: "group", group: { id: room.id, busyBotId: "b1", working: true } });
    record();
    expect(faces).toEqual(expected);
  });

  it("keeps the asker on the working row when the server echoes the answer", async () => {
    const question: Message = {
      id: "question", at: 95_000, role: "bot", kind: "options",
      from: { botId: "b2", name: "NBS", color: "green" },
      card: { askUser: true, title: "Pick a day", subtitle: "What day?", options: [] },
    };
    await mount({ ...room, messages: [...room.messages, question] });
    await send("Friday");
    expect(faces).toEqual(["NBS avatar"]);
    await frame({ kind: "message", threadId: room.threadId, message: { ...line("u2", "Friday", `s${sends}`), at: 100_000 } });
    record();
    expect(faces).toEqual(["NBS avatar"]);
  });

  it("shows no bot for a person whose name starts with a bot's", async () => {
    const people = [{ id: "p1", name: "Wink Lee" }, { id: "p2", name: "Wink 2" }];
    await mount({ ...room, hosted: { roomId: "r1" }, room: { name: "Room", people, joins: [] } });
    await send("@Wink Lee hello");
    expect(faces).toEqual(["Room avatar"]);
    await frame({ kind: "group.send.idle", threadId: room.threadId, sendId: `s${sends}` });
    await send("@Wink 2 hello");
    expect(faces).toEqual(["Room avatar"]);
    await frame({ kind: "group.send.idle", threadId: room.threadId, sendId: `s${sends}` });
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

  it("ends a teammate's tagged bot that never answers at the host's idle while its PC is on", async () => {
    const teamBots = [{ id: "tb1", name: "Scout", color: "purple", owner: "p1" }];
    await mount({ ...room, hosted: { roomId: "r1" }, room: { name: "Room", people: [{ id: "p1", name: "Sam" }], joins: [], teamBots, online: ["p1"] } });
    await send("@Scout hello");
    expect(faces).toEqual(["Scout avatar"]);
    await frame({ kind: "message", threadId: "gt", message: line("m1", "@Scout hello", `s${sends}`) });
    await frame({ kind: "group.send.idle", threadId: "gt", sendId: `s${sends}` });
    await act(async () => vi.advanceTimersByTime(600_000));
    expect(host.querySelectorAll("[data-turn-mascot]")).toHaveLength(0);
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
