// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import { REPLY_STYLE_KEY } from "@/lib/reply-style";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.last = this; }
}

const user: Message = { id: "u1", at: Date.now(), role: "user", kind: "text", text: "Explain the change" };
const bot: Bot = {
  id: "b1", threadId: "t1", name: "Helper", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: true, activity: "working",
  modelSelection: { mode: "pinned", instanceId: "inst", model: "m" }, messages: [user],
};
const group: Group = {
  id: "g1", threadId: "t1", name: "Room", memberIds: ["b1"], busyBotId: "b1", messages: [user], bulletin: "",
  defaultResponder: { kind: "member", botId: "b1" }, unread: false, createdAt: user.at, setupCompletedAt: user.at,
};
let store: ReturnType<typeof useStore>;
let unmount: (() => Promise<void>) | undefined;
const animate = vi.fn(() => ({ cancel: vi.fn() } as unknown as Animation));
const originalAnimate = Element.prototype.animate;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  Element.prototype.animate = animate;
  animate.mockClear();
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  Element.prototype.animate = originalAnimate;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function emit(frame: object, lastEventId = "") {
  await act(async () => FakeEventSource.last.onmessage!({ data: JSON.stringify(frame), lastEventId }));
}

async function advance(ms = 16) {
  await act(async () => { vi.advanceTimersByTime(ms); });
}

async function delta(text: string, lastEventId = "") {
  await emit({ kind: "runtime", event: { type: "content.delta", threadId: "t1", turnId: "turn1", streamKind: "assistant_text", delta: text } }, lastEventId);
  await advance();
}

const started = { kind: "runtime", event: { type: "turn.started", threadId: "t1", turnId: "turn1" } };
const reply = (text: string): Message => ({ id: "a1", parentId: "u1", at: user.at + 1, role: "bot", kind: "text", text, from: { botId: "b1", name: "Helper", color: "blue" } });

function snapshot(room: boolean, messages: Message[], busy: boolean, threadId = "t1") {
  vi.mocked(fetch).mockImplementation(async (url) => String(url) === "/api/bots?messages=200"
    ? Response.json({
      bots: [{ ...bot, threadId: room ? "bot-thread" : threadId, busy, activity: busy ? "working" : "idle", messages: room ? [] : messages }],
      groups: room ? [{ ...group, busyBotId: busy ? "b1" : null, messages }] : [],
      computerControl: {},
    })
    : Response.json({}, { status: 404 }));
}

async function mount(room = false, history: Message[] = [user]) {
  vi.stubGlobal("fetch", vi.fn());
  snapshot(room, history, true);
  function View() {
    store = useStore();
    const current = room ? store.state.groups[0] : store.state.bots[0];
    return current ? (room ? createElement(GroupView, { group: current as Group }) : createElement(ChatView, { bot: current as Bot })) : null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(View))));
  await emit({ kind: "hello", resumed: false, cursor: "s:0" });
  for (let i = 0; i < 20 && !store.state.hydrated; i++) await act(async () => {});
  expect(store.state.hydrated).toBe(true);
  return host;
}

async function reconnect(room: boolean, messages: Message[], busy = false, threadId = "t1") {
  const before = store.state.snapshots;
  snapshot(room, messages, busy, threadId);
  await emit({ kind: "hello", resumed: false, cursor: "new:4" });
  for (let i = 0; i < 20 && store.state.snapshots === before; i++) await act(async () => {});
  expect(store.state.snapshots).toBe(before + 1);
}

describe("paragraph reply reveal", () => {
  beforeEach(() => localStorage.setItem(REPLY_STYLE_KEY, "paragraphs"));

  it.each([false, true])("shows finished blocks once through the settled swap, room=%s", async (room) => {
    const host = await mount(room);
    await emit(started);
    await delta("First thought");
    const first = host.querySelector(".chat-md > :first-child");
    expect(first?.textContent).toBe("First thought");
    expect(animate).not.toHaveBeenCalled();
    await delta(".\n\nSecond");
    expect(host.querySelector(".chat-md > :first-child")).toBe(first);
    expect(host.querySelector(".chat-md")?.textContent).toBe("First thought.");
    expect(animate).not.toHaveBeenCalled();
    await emit({ kind: "bot", bot: { id: "b1", name: "Helper updated" } });
    expect(animate).not.toHaveBeenCalled();
    await delta(" thought.\n\nTail");
    expect(host.querySelector(".chat-md")?.textContent).toBe("First thought.Second thought.");
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate).toHaveBeenLastCalledWith(
      [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "translateY(0)" }],
      { duration: MOTION_LARGE_MS, easing: EASE_STANDARD },
    );
    await emit({ kind: "message", threadId: "t1", message: reply("First thought.\n\nSecond thought.\n\nTail") });
    expect(host.querySelector(".chat-md > :first-child")).toBe(first);
    expect(host.querySelector(".chat-md")?.textContent).toBe("First thought.\nSecond thought.\nTail");
    expect(animate).toHaveBeenCalledTimes(1);
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn1" } });
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps the live reply through incoming notes and chips, room=%s", async (room) => {
    const host = await mount(room);
    await emit(started);
    await delta("Opening.");
    const first = host.querySelector(".chat-md > :first-child");
    expect(first?.textContent).toBe("Opening.");
    const note: Message = { id: "note", parentId: "u1", at: user.at + 1, role: "bot", kind: "note", text: "Worker note" };
    const chip: Message = {
      id: "chip", parentId: note.id, at: user.at + 2, role: "bot", kind: "activity", tool: { name: "Delegated to @Peer" },
      comm: { groupId: "pair", withBotId: "b2", withName: "Peer", withColor: "blue" },
    };
    for (const message of [note, chip]) {
      await emit({ kind: "message", threadId: "t1", message });
      expect(host.querySelector(".chat-md > :first-child")).toBe(first);
    }
    await delta("\n\nMore.\n\nTail");
    expect(host.querySelector(".chat-md")?.textContent).toBe("Opening.More.");
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps the same live node through a mid-turn send and settlement, room=%s", async (room) => {
    const host = await mount(room);
    await emit(started);
    await delta("Opening.\n\nMore.\n\nTail");
    const live = host.querySelector('[data-mid^="stream:"]');
    const first = live?.querySelector(".chat-md > :first-child");
    expect(first?.textContent).toBe("Opening.");
    animate.mockClear();
    const followUp: Message = { ...user, id: "u2", parentId: "u1", at: user.at + 1, text: "Keep going", steered: true };
    await emit({ kind: "message", threadId: "t1", message: followUp });
    expect(host.querySelector('[data-mid^="stream:"]')).toBe(live);
    expect(live?.querySelector(".chat-md > :first-child")).toBe(first);
    expect(animate).not.toHaveBeenCalled();
    await emit({ kind: "message", threadId: "t1", message: { ...reply("Opening.\n\nMore.\n\nTail"), parentId: "u2", at: user.at + 2 } });
    expect(host.querySelector('[data-mid="a1"]')).toBe(live);
    expect(live?.querySelector(".chat-md > :first-child")).toBe(first);
    expect(animate).not.toHaveBeenCalled();
  });

  it("keeps the room speaker's live text when another member's text lands", async () => {
    const host = await mount(true);
    await emit(started);
    await delta("Opening.");
    const live = host.querySelector('[data-mid^="stream:"]');
    expect(live?.textContent).toContain("Opening.");
    const peer: Message = { ...reply("Peer's update"), id: "peer", from: { botId: "b2", name: "Peer", color: "blue" } };
    await emit({ kind: "message", threadId: "t1", message: peer });
    expect(host.querySelector('[data-mid="peer"]')?.textContent).toContain("Peer's update");
    expect(host.querySelector('[data-mid^="stream:"]')).toBe(live);
    await delta("\n\nMore.\n\nTail");
    expect(live?.querySelector(".chat-md")?.textContent).toBe("Opening.More.");
    await emit({ kind: "message", threadId: "t1", message: { ...reply("Opening.\n\nMore.\n\nTail"), parentId: "peer", at: user.at + 2 } });
    expect(host.querySelector('[data-mid="a1"]')).toBe(live);
    expect(host.querySelector('[data-mid^="stream:"]')).toBeNull();
  });

  it("lands history and synced replies without a fade", async () => {
    const host = await mount(false, [user, reply("Saved.\n\nHistory.")]);
    expect(host.querySelector(".chat-md")?.textContent).toContain("Saved.");
    await emit({ kind: "message", threadId: "t1", message: { ...reply("Synced."), id: "a2", parentId: "a1" } });
    expect(host.textContent).toContain("Synced.");
    expect(animate).not.toHaveBeenCalled();
  });

  it("lands a resumed stream whole without a fade", async () => {
    const host = await mount();
    await delta("A stream already in progress");
    expect(host.querySelector(".chat-md")?.textContent).toBe("A stream already in progress");
    expect(animate).not.toHaveBeenCalled();
  });

  it("lands replay and window backlog whole without another fade", async () => {
    const host = await mount();
    await emit(started);
    await delta("First.\n\n", "s:2");
    animate.mockClear();
    const visible = vi.spyOn(document, "visibilityState", "get");
    visible.mockReturnValue("hidden");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    visible.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await emit({ kind: "hello", resumed: true, cursor: "s:4" });
    await delta("Replayed unfinished", "s:3");
    expect(host.querySelector(".chat-md")?.textContent).toContain("Replayed unfinished");
    expect(animate).not.toHaveBeenCalled();
    visible.mockReturnValue("hidden");
    await emit({ kind: "runtime", event: { type: "content.delta", threadId: "t1", turnId: "turn1", streamKind: "assistant_text", delta: " backlog" } });
    visible.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(host.querySelector(".chat-md")?.textContent).toContain("Replayed unfinished backlog");
    expect(animate).not.toHaveBeenCalled();
  });

  it("keeps block boundaries under reduced motion without animating", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    const host = await mount();
    await emit(started);
    await delta("Complete.\n\nUnfinished");
    expect(host.querySelector(".chat-md")?.textContent).toBe("Complete.");
    expect(animate).not.toHaveBeenCalled();
  });

  it("flushes an unfinished tail at turn end before the saved row arrives", async () => {
    const host = await mount();
    await emit(started);
    await delta("Complete.\n\nUnfinished");
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn1" } });
    expect(host.querySelector(".chat-md")?.textContent).toBe("Complete.Unfinished");
  });

  it.each([false, true])("shows a finished reply once when reconnect replaces a missed save, room=%s", async (room) => {
    const host = await mount(room);
    const text = "The answer.";
    await emit(started);
    await delta(text);
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn1" } });
    expect(host.querySelector(".chat-md")?.textContent).toBe(text);
    await reconnect(room, [user, reply(text)]);
    expect(host.querySelector('[data-mid="a1"] .chat-md')?.textContent).toBe(text);
    expect([...host.querySelectorAll(".chat-md")].map((row) => row.textContent)).toEqual([text]);
  });

  it("shows a finished reply once when reopening a task missing from the reconnect snapshot", async () => {
    const host = await mount();
    const text = "Answer for the first task.";
    const saved = reply(text);
    await emit(started);
    await delta(text);
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn1" } });
    expect(host.querySelector(".chat-md")?.textContent).toBe(text);

    await reconnect(false, [{ ...user, id: "other-user", text: "Other task" }], false, "other-task");
    expect(store.state.bots[0].threadId).toBe("other-task");
    expect(host.textContent).not.toContain(text);

    await emit({ kind: "bot", bot: { ...bot, busy: false, activity: "idle", activeLeafId: saved.id, messages: [user, saved] } });
    expect(store.state.bots[0].threadId).toBe("t1");
    expect(host.querySelector('[data-mid="a1"] .chat-md')?.textContent).toBe(text);
    expect([...host.querySelectorAll(".chat-md")].map((row) => row.textContent)).toEqual([text]);
  });

  it.each([false, true])("keeps focus on a settled reply link after reconnect, room=%s", async (room) => {
    const host = await mount(room);
    const saved = reply("See [the guide](https://example.com/guide).");
    await emit(started);
    await delta(saved.text ?? "");
    await emit({ kind: "message", threadId: "t1", message: saved });
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn1" } });
    const link = host.querySelector<HTMLAnchorElement>('[data-mid="a1"] .chat-md a');
    link?.focus();
    expect(document.activeElement).toBe(link);
    await reconnect(room, [user, saved]);
    expect(host.querySelector('[data-mid="a1"] .chat-md a')).toBe(link);
    expect(document.activeElement).toBe(link);
  });

  it.each([
    ["suffix", false, ""],
    ["suffix", true, ""],
    ["middle", false, " More follows."],
    ["middle", true, " More follows."],
  ])("keeps focus when reconnect saves a reply received only as a %s fragment, room=%s", async (_position, room, tail) => {
    localStorage.setItem(REPLY_STYLE_KEY, "live");
    const host = await mount(room);
    const fragment = "See [the guide](https://example.com/guide).";
    await delta(fragment);
    const live = host.querySelector('[data-mid^="stream:"]');
    const link = live?.querySelector<HTMLAnchorElement>(".chat-md a");
    expect(link?.textContent).toBe("the guide");
    link?.focus();
    expect(document.activeElement).toBe(link);

    await reconnect(room, [user, reply(`First part. ${fragment}${tail}`)]);
    const row = host.querySelector('[data-mid="a1"]');
    expect(row?.querySelector(".chat-md")?.textContent).toBe(`First part. See the guide.${tail}`);
    expect(row).toBe(live);
    expect(row?.querySelector(".chat-md a")).toBe(link);
    expect(document.activeElement).toBe(link);
    expect(host.querySelectorAll(".chat-md")).toHaveLength(1);
  });

  it.each([false, true])("does not reuse the live reply when two saved replies contain the fragment, room=%s", async (room) => {
    localStorage.setItem(REPLY_STYLE_KEY, "live");
    const host = await mount(room);
    const fragment = "See [the guide](https://example.com/guide).";
    await delta(fragment);
    const live = host.querySelector('[data-mid^="stream:"]');
    const link = live?.querySelector<HTMLAnchorElement>(".chat-md a");
    expect(link?.textContent).toBe("the guide");
    link?.focus();
    expect(document.activeElement).toBe(link);

    const first = reply(`First part. ${fragment} More follows.`);
    const second = { ...reply(`${fragment} Another answer.`), id: "a2", parentId: first.id, at: first.at + 1 };
    await reconnect(room, [user, first, second]);
    expect(host.querySelectorAll(".chat-md a")).toHaveLength(2);
    expect(live?.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(link);
  });

  it("keeps focus on a settled room reply when another task is deleted", async () => {
    const host = await mount(true);
    const activeTask = { threadId: "t1", title: "Current task", createdAt: user.at };
    const otherTask = { ...activeTask, threadId: "t2", title: "Other task" };
    await emit({ kind: "group", group: { ...group, tasks: [activeTask, otherTask] } });
    const saved = reply("See [the guide](https://example.com/guide).");
    await emit(started);
    await delta(saved.text ?? "");
    await emit({ kind: "message", threadId: "t1", message: saved });
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn1" } });
    const row = host.querySelector('[data-mid="a1"]');
    const link = row?.querySelector<HTMLAnchorElement>(".chat-md a");
    expect(link?.textContent).toBe("the guide");
    link?.focus();
    expect(document.activeElement).toBe(link);

    await emit({ kind: "group", group: { ...group, busyBotId: null, tasks: [activeTask], messages: [user, saved] } });
    expect(store.state.groups[0].tasks).toEqual([activeTask]);
    expect(host.querySelector('[data-mid="a1"]')).toBe(row);
    expect(row?.querySelector(".chat-md a")).toBe(link);
    expect(document.activeElement).toBe(link);
  });

  it.each([false, true])("keeps the live reply node when reconnect delivers its saved row, room=%s", async (room) => {
    localStorage.setItem(REPLY_STYLE_KEY, "live");
    const host = await mount(room);
    await emit(started);
    await delta("The partial");
    const live = host.querySelector('[data-mid^="stream:"]');
    const visible = live?.querySelector(".chat-md")?.textContent;
    expect(visible).toMatch(/^T/);
    expect("The partial".startsWith(visible ?? "")).toBe(true);
    expect(visible).not.toBe("The partial");
    const saved = reply("The partial becomes final.");
    const peer = { ...saved, id: "peer", from: { botId: "b2", name: "Peer", color: "blue" as const } };
    await reconnect(room, room ? [user, peer, saved] : [user, saved], true);
    const row = host.querySelector('[data-mid="a1"]');
    expect(row?.textContent).toContain(saved.text);
    expect(row).toBe(live);
  });

  it.each([false, true])("clears an unsettled stream after terminal failure, room=%s", async (room) => {
    const host = await mount(room);
    await emit(started);
    await delta("Complete.\n\nUnfinished");
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: "t1", turnId: "turn1", ok: false, stopReason: "exit_before_result" } });
    expect(host.querySelector(".chat-md")).toBeNull();
  });

  it("renders a settled reference link after streaming", async () => {
    const host = await mount();
    await emit(started);
    const text = "See [docs][d].\n\n[d]: https://example.com";
    await delta(text);
    await emit({ kind: "message", threadId: "t1", message: reply(text) });
    expect(host.querySelector('.chat-md a[href="https://example.com"]')?.textContent).toBe("docs");
  });
});
