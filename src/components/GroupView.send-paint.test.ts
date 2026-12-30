// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setRoomHolds } from "@/lib/drafts";
import { I18nProvider } from "@/lib/i18n";
import { TRANSCRIPT_TAIL_SIZE } from "@/lib/transcript-window";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { GroupView } from "./GroupView";

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "b1", threadId: "t1", name: "Atlas", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: true, activity: "working", workingThreadId: "gt", modelSelection: { instanceId: "inst", model: "m" }, messages: [],
};
const line = (id: string, text: string, sendId?: string): Message => ({ id, at: 90_000, role: "user", kind: "text", text, sendId });
const room: Group = {
  id: "g1", threadId: "gt", name: "Room", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId: "b1", messages: [line("u1", "go ahead")],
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

type Frame = { kind: "hello"; resumed: boolean; cursor: string } | { kind: "message"; threadId: string; message: Message; imported?: boolean } | { kind: "message.patch"; threadId: string; message: Message }
  | { kind: "thread"; threadId: string; activeLeafId: string } | { kind: "group"; group: Partial<Group> };
const frames = (values: Frame[]) => act(async () => {
  for (const value of values) FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" });
});
const frame = (value: Frame) => frames([value]);
const shown = (text: string) => host.querySelector('[role="log"]')?.textContent?.split(text).length ?? 0;
const roomPosts = () => vi.mocked(fetch).mock.calls
  .filter(([url]) => String(url) === "/api/groups/g1/messages")
  .map(([, init]) => {
    const { sendId, actedAt, waited, sendSeq, sentAfterId } = JSON.parse(String(init?.body)) as Message;
    return { sendId, actedAt, waited, sendSeq, sentAfterId };
  });

async function mount(idle = false, messages = room.messages, extra: Partial<Group> = {}) {
  // the send POST never answers, as when the server holds it for sync
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json(idle
      ? { bots: [{ ...bot, busy: false, activity: undefined }], groups: [{ ...room, messages, busyBotId: undefined, ...extra }], computerControl: {} }
      : { bots: [bot], groups: [{ ...room, messages, ...extra }], computerControl: {} })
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

describe("GroupView sent lines", () => {
  it("measures the short tail at its real height when a group opens", async () => {
    await mount(true, Array.from({ length: 200 }, (_, i) => line(String(i), "Line " + i)));
    const pane = host.querySelector<HTMLElement>("[data-room-transcript]")!;
    expect(pane.querySelectorAll("[data-mid]")).toHaveLength(TRANSCRIPT_TAIL_SIZE);
    expect(pane.hasAttribute("data-compact-transcript")).toBe(true);
  });

  it("shows a line the moment it is sent, while the server still holds it", async () => {
    await mount();
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "one more thing", sendId: "s1" }));
    expect(shown("one more thing")).toBe(2);
  });

  it("offers Reply on a sent line only once the server has it", async () => {
    await mount();
    const reply = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Reply to message"]')].at(-1);
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "one more thing", sendId: "s1" }));
    expect(reply()?.disabled).toBe(true);
    await frame({ kind: "message", threadId: "gt", message: line("u2", "one more thing", "s1") });
    expect(reply()?.disabled).toBe(false);
  });

  it("keeps a line sent into an idle room through a reconnect while the server still holds it", async () => {
    await mount(true);
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "one more thing", sendId: "s1" }));
    expect(shown("one more thing")).toBe(2);
    await frame({ kind: "hello", resumed: false, cursor: "s:1" });
    expect(shown("one more thing")).toBe(2);
  });

  it("draws a line typed while the link is down once, as a waiting one with Cancel", async () => {
    await mount(true);
    await act(async () => { FakeEventSource.last.onopen?.(); });
    await act(async () => { FakeEventSource.last.onerror?.(); });
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "one more thing", sendId: "s1", threadId: "gt", keep: { draftId: "group:g1:gt", text: "one more thing" } }));
    expect(shown("one more thing")).toBe(2);
    const row = host.querySelector('[data-mid="s1"]')!;
    expect(row.textContent).toContain("Sends next");
    expect(roomPosts()).toEqual([]);
    await act(async () => row.querySelector("[data-orbit-message='user']")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })));
    await act(async () => document.querySelector<HTMLElement>("[data-menu-cancel-queued]")!.click());
    expect(shown("one more thing")).toBe(1);
  });

  it("quotes the line a sent reply answers while the server still holds it", async () => {
    await mount();
    expect(shown("go ahead")).toBe(2);
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "yes", sendId: "s1", replyToId: "u1" }));
    expect(shown("go ahead")).toBe(3);
  });

  it("keeps one copy when the server's message lands", async () => {
    await mount();
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "one more thing", sendId: "s1" }));
    await frame({ kind: "message", threadId: "gt", message: line("u2", "one more thing", "s1") });
    expect(shown("one more thing")).toBe(2);
  });

  it("draws a hosted room in room-log order, the order a joined member sees", async () => {
    await mount(false, room.messages, { hosted: { roomId: "r1" } });
    const order = () => [...host.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid")).filter((id) => ["u1", "guest", "s1", "h1"].includes(id ?? ""));
    vi.setSystemTime(92_000);
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "host line", sendId: "s1" }));
    // a guest's line commits to the room log while the host's steer still waits on the engine
    await frame({ kind: "message", threadId: "gt", message: { ...line("guest", "guest line"), at: 95_000, roomEntryId: "e1" } });
    expect(order()).toEqual(["u1", "guest", "s1"]);
    await frame({ kind: "message", threadId: "gt", message: { ...line("h1", "host line", "s1"), at: 96_000, actedAt: 92_000, roomEntryId: "e2" } });
    expect(order()).toEqual(["u1", "guest", "h1"]);
  });

  const drawn = () => [...host.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid"));
  const answer = (id: string, at: number): Message => ({ id, at, role: "bot", kind: "text", text: id, from: { botId: "b1", name: "Atlas", color: "blue" } });
  // written on another PC that had only the room's first line yet
  const asked: Message = { ...line("q1", "asked elsewhere", "s9"), at: 90_600, actedAt: 90_500, sendSeq: 1, sentAfterId: "u1" };

  it("draws another PC's question where the room has it, below the answers that PC had not seen", async () => {
    await mount(true, [...room.messages, answer("a1", 91_000), answer("a2", 92_000), asked]);
    expect(drawn()).toEqual(["u1", "a1", "a2", "q1"]);
  });

  it.each([
    ["another PC's question", asked],
    ["a line typed into a long answer", { ...asked, steered: true }],
  ])("mounts %s when a jump asks for it", async (_, target) => {
    const rows = [...room.messages, ...Array.from({ length: 199 }, (_, i) => answer(`a${i}`, 91_000 + i))];
    await mount(true, rows.toSpliced(150, 0, target));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "gt", messageId: "q1" }));
    expect(drawn()).toContain("q1");
  });

  const linked = Array.from({ length: 400 }, (_, i): Message => ({ ...answer(`r${i}`, 1_000 + i), parentId: i ? `r${i - 1}` : null }));
  // what sync sends once another PC wrote `count` lines between rows `at` and `at + 1`
  const late = (at: number, count: number): Frame[] => [
    ...Array.from({ length: count }, (_, i): Frame => ({ kind: "message", threadId: "gt", imported: true, message: { ...answer(`late${i}`, 1_000 + at), parentId: i ? `late${i - 1}` : `r${at}` } })),
    { kind: "message.patch", threadId: "gt", message: { ...linked[at + 1]!, parentId: `late${count - 1}` } },
    { kind: "thread", threadId: "gt", activeLeafId: "r399" },
  ];

  it.each([["one line", 1], ["a day's lines", 150]])("keeps the rows a reader has open when %s of another PC land above them", async (_, count) => {
    await mount(true, linked);
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "gt", messageId: "r100" }));
    const open = drawn();
    expect(open).toContain("r100");
    expect(open).not.toContain("r399");
    await frames(late(60, count));
    expect(drawn()).toEqual(open.toSpliced(open.indexOf("r61"), 0, ...Array.from({ length: count }, (_, i) => `late${i}`)));
  });

  it("draws another PC's line in an open jump, below the line it hangs on", async () => {
    await mount(true, linked.slice(-40), { hasMore: true });
    vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("around=r100")
      ? Response.json({ messages: linked.slice(60, 140), hasMore: true })
      : new Promise<Response>(() => {}));
    await act(async () => store.dispatch({ type: "focusMessage", threadId: "gt", messageId: "r100" }));
    const open = drawn();
    expect(open).toContain("r100");
    await frames(late(100, 1));
    expect(drawn()).toEqual(open.toSpliced(open.indexOf("r101"), 0, "late0"));
  });

  it("loads the lines above by itself when another PC's change took them along from further up", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-orbit-transcript") ? 400 : 0; });
    await mount(true, linked.slice(-40), { hasMore: true });
    const taken = { ...answer("taken", 1_379), parentId: "r379" };
    vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("before=r380")
      ? Response.json({ messages: [...linked.slice(340, 380), taken], hasMore: true })
      : new Promise<Response>(() => {}));
    await frames([{ kind: "message.patch", threadId: "gt", message: { ...linked[380]!, parentId: "taken" } }, { kind: "thread", threadId: "gt", activeLeafId: "r399" }]);
    expect(drawn().slice(-22)).toEqual(["r379", "taken", ...linked.slice(380).map((row) => row.id)]);
  });

  it("draws a line stored before send order where it was stored", async () => {
    // written before lines carried a send order: a sent time, no waited mark
    const earlier = { ...line("g0", "보낸 줄", "s0"), at: 96_000, steered: true, actedAt: 94_000 };
    await mount(false, [...room.messages, { id: "m0", at: 95_000, role: "bot", kind: "text", text: "답장 0", from: { botId: "b1", name: "Atlas", color: "blue" } }, earlier]);
    const order = () => [...host.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid")).filter((id) => ["u1", "m0", "g0"].includes(id ?? ""));
    expect(order()).toEqual(["u1", "m0", "g0"]);
  });

  it.each([
    ["a room", {}],
    ["a hosted room", { hosted: { roomId: "r1" } }],
  ])("draws a line held in %s below the reply it waited for, live and after reload", async (_, extra: Partial<Group>) => {
    const reply: Message = { id: "m1", at: 103_000, role: "bot", kind: "text", text: "the reply it waited for", from: { botId: "b1", name: "Atlas", color: "blue" } };
    await mount(true, [...room.messages, reply], extra);
    const order = () => [...host.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid")).filter((id) => ["u1", "m1", "s1", "g1"].includes(id ?? ""));
    vi.setSystemTime(105_000);
    // held with Ctrl+Enter at 100_000, sent as the room settled: Send now on the held line sends the same
    await act(async () => store.dispatch({ type: "sendGroup", groupId: "g1", text: "held line", sendId: "s1", actedAt: 100_000, waited: true }));
    expect(order()).toEqual(["u1", "m1", "s1"]);
    const stored: Message = { ...line("g1", "held line", "s1"), ...roomPosts()[0]!, at: 105_200 };
    await frame({ kind: "message", threadId: "gt", message: stored });
    expect(order()).toEqual(["u1", "m1", "g1"]);

    await unmount?.();
    await mount(true, [...room.messages, reply, stored], extra);
    expect(order()).toEqual(["u1", "m1", "g1"]);
  });

  it("draws a line a closed room sends as it settles below the reply it waited for", async () => {
    await mount(false, room.messages, { working: true });
    const order = () => [...host.querySelectorAll("[data-mid]")].map((el) => el.getAttribute("data-mid")).filter((id) => ["u1", "m1", "s1", "g1"].includes(id ?? ""));
    await act(async () => store.dispatch({ type: "select", id: "b1" }));
    setRoomHolds(localStorage, "group:g1:gt", [{ text: "held line", requestText: "held line", sendId: "s1", threadId: "gt", revision: 0, attachments: [], at: 100_000 }]);
    await frame({ kind: "message", threadId: "gt", message: { id: "m1", at: 103_000, role: "bot", kind: "text", text: "the reply it waited for", from: { botId: "b1", name: "Atlas", color: "blue" } } });
    vi.setSystemTime(105_000);
    await frame({ kind: "group", group: { id: "g1", threadId: "gt", working: false } });
    await act(async () => store.dispatch({ type: "select", id: "g1" }));
    expect(order()).toEqual(["u1", "m1", "s1"]);
    await frame({ kind: "message", threadId: "gt", message: { ...line("g1", "held line", "s1"), ...roomPosts()[0]!, at: 105_200 } });
    expect(order()).toEqual(["u1", "m1", "g1"]);
  });

  it.each([["steered into the turn", true], ["saved for a turn of its own", undefined]])("keeps every line %s where it was sent while a member replies, live and after reload", async (_, steered) => {
    await mount();
    const names: Record<string, string> = { u1: "U", s1: "L1", g1: "L1", s2: "L2", g2: "L2", s3: "L3", g3: "L3", m1: "M1", m2: "M2" };
    const order = () => [...host.querySelectorAll("[data-mid]")].map((el) => names[el.getAttribute("data-mid") ?? ""]).filter(Boolean);
    const landed: Message[] = [];
    let seen: string[] = [];
    const at = async (time: number, run: () => unknown) => {
      vi.setSystemTime(time);
      await act(async () => {
        await run();
      });
      const now = order();
      expect(now.slice(0, seen.length), `moved at ${time}`).toEqual(seen);
      seen = now;
    };
    const send = (sendId: string, text: string) => store.dispatch({ type: "sendGroup", groupId: "g1", text, sendId });
    const land = (message: Message) => {
      landed.push(message);
      return frame({ kind: "message", threadId: "gt", message });
    };
    const member = (id: string, text: string, at: number): Message => ({ id, at, role: "bot", kind: "text", text, from: { botId: "b1", name: "Atlas", color: "blue" } });
    const mine = (id: string, sendId: string, text: string, at: number): Message => ({ ...line(id, text, sendId), ...roomPosts().find((body) => body.sendId === sendId)!, at, steered });

    await at(100_000, () => send("s1", "이거 이상해"));
    await at(100_600, () => land(member("m1", "답장 1", 100_600)));
    await at(100_900, () => land(mine("g1", "s1", "이거 이상해", 100_900)));
    await at(101_500, () => send("s2", "메시지들"));
    await at(102_000, () => send("s3", "한 번 더"));
    await at(102_300, () => land(member("m2", "답장 2", 102_300)));
    await at(102_600, () => land(mine("g2", "s2", "메시지들", 102_600)));
    await at(102_900, () => land(mine("g3", "s3", "한 번 더", 102_900)));
    expect(roomPosts().map((body) => body.sentAfterId)).toEqual(["u1", "g1", "g1"]);
    expect(seen).toEqual(["U", "L1", "M1", "L2", "L3", "M2"]);

    const live = seen;
    await unmount?.();
    await mount(false, [...room.messages, ...landed]);
    expect(order()).toEqual(live);
  });
});
