// @vitest-environment happy-dom
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReconnectingCue } from "@/components/ReconnectingCue";
import { applyLocale } from "@/lib/i18n";
import { afterFirstList } from "@/lib/first-list";
import { landOnSearchHit } from "@/lib/focus-message";
import { lastMemory, rememberMemory } from "@/lib/memory-last";
import { buffersForTurn } from "@/lib/turn-stage";
import * as redact from "../../server/redact.ts";
import { SNAPSHOT_CACHE_KEY } from "./snapshot-cache";
import { openNotificationTarget, StoreProvider, useStore, useStreaming, type Bot, type Message, type TaskResumePacket } from "./store";

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(url: string) { FakeEventSource.last = this; asked.push(url); }
}

const message = (id: string): Message => ({ id, at: Number(id.slice(1)), role: "user", kind: "text", text: id });
const bot = (id = "b1", messages = [message("m1")]): Bot => ({ id, threadId: `t${id}`, name: "Scout", color: "blue", unread: false, messages }) as Bot;
let store: ReturnType<typeof useStore>;
let stream: ReturnType<typeof useStreaming>;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let requests: Array<(response: Response) => void>;
let fetchMock: ReturnType<typeof vi.fn>;
let asked: string[] = [];

async function mount(cached = false) {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  window.location.href = "https://phone.example/";
  if (cached) localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [bot()], groups: [], selectedId: "b1" }));
  requests = [];
  asked = [];
  fetchMock = vi.fn((url: string) => {
    asked.push(url);
    return url.startsWith("/api/bots?")
      ? new Promise<Response>((resolve) => requests.push(resolve))
      : Promise.resolve(Response.json({ instances: [], routines: [], runs: [] }));
  });
  vi.stubGlobal("fetch", fetchMock);
  function Probe() {
    if (!asked.includes("drawn")) asked.push("drawn");
    store = useStore();
    stream = useStreaming();
    const id = store.state.selectedId;
    useEffect(() => {
      void fetch("/api/joined/rooms/r1");
      void afterFirstList(() => fetch("/api/storage"));
    }, []);
    return id ? createElement(ReconnectingCue, { key: id }) : null;
  }
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
}

const botsCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/bots?"));
const emit = (frame: object, cursor = "") => act(async () => FakeEventSource.last.onmessage!({ data: JSON.stringify(frame), lastEventId: cursor }));
const hello = (cursor = "s:1") => emit({ kind: "hello", resumed: false, cursor });
const finish = (index: number, cursor: string, messages = [message("m1")]) => act(async () => requests[index]!(Response.json({ bots: [bot("b1", messages), bot("b2")], groups: [], cursor })));

afterEach(async () => {
  await act(async () => root?.unmount()); host?.remove();
  localStorage.clear(); applyLocale("en");
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("phone cold open", () => {
  it.each(["copy", "group"])("keeps a later pick when a %s finishes creating", async (kind) => {
    await mount();
    await hello();
    await finish(0, "s:1");
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation((url: string) => url === "/api/groups" || url === "/api/bots"
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : Promise.resolve(Response.json({ bot: bot("copy") })));
    await act(async () => store.dispatch(kind === "copy" ? { type: "duplicateBot", botId: "b1" } : { type: "createGroup", memberIds: ["b1"] }));
    await act(async () => store.dispatch({ type: "select", id: "b2" }));
    await act(async () => answer(Response.json(kind === "copy" ? { bot: bot("copy") } : { group: { id: "room", threadId: "room", name: "Room", messages: [], memberIds: ["b1"] } })));
    expect(store.state.selectedId).toBe("b2");
    expect(kind === "copy" ? store.state.bots.some(b => b.id === "copy") : store.state.groups.some(g => g.id === "room")).toBe(true);
  });

  it.each(["bot", "group"])("keeps a %s opened after a list request until a newer list confirms deletion", async (kind) => {
    await mount();
    await hello();
    await finish(0, "s:1");
    await hello("s:2");
    if (kind === "bot") {
      await act(async () => store.dispatch({ type: "botAdded", bot: bot("new") }));
    } else {
      await act(async () => store.dispatch({ type: "groupPatched", group: { id: "new", threadId: "tnew", memberIds: ["b1"], messages: [] } }));
      await act(async () => store.dispatch({ type: "select", id: "new" }));
    }
    expect(store.state.selectedId).toBe("new");
    await finish(1, "s:2");
    expect(store.state.selectedId).toBe("new");
    const rows = () => kind === "bot" ? store.state.bots : store.state.groups;
    expect(rows().filter(row => row.id === "new")).toHaveLength(1);
    await hello("s:3");
    await finish(2, "s:3");
    expect(store.state.selectedId).toBe("b1");
    expect(rows().some(row => row.id === "new")).toBe(false);
  });

  it.each(["search", "bot reload", "group reload", "group change", "group deletion"])("drops a late task reply after a newer live change (%s)", async (change) => {
    await mount();
    await hello();
    const group = { id: "g1", name: "Room", threadId: "tg", memberIds: ["b1"], messages: [] };
    const list = { bots: [bot()], groups: [group], cursor: "s:1" };
    await act(async () => requests[0]!(Response.json(list)));
    const room = change.startsWith("group");
    const target = { ...(room ? group : bot()), threadId: "other", messages: [message("m2")] };
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation((url: string) => url.endsWith("/tasks/other")
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : Promise.resolve(Response.json(list)));
    let landed: Promise<boolean> | undefined;
    await act(async () => {
      if (change === "search") {
        landed = landOnSearchHit({ botId: "b1", threadId: "other", messageId: "m2", onActivePath: true, name: "Scout", role: "user", kind: "text", at: 2, snippet: "m2", matchStart: 0, matchLength: 2 }, store.state, store.dispatch);
      } else if (room) store.dispatch({ type: "switchGroupTask", groupId: "g1", threadId: "other" });
      else store.dispatch({ type: "switchTask", botId: "b1", threadId: "other" });
    });
    await emit(room ? { kind: "group", group: target } : { kind: "bot", bot: target });
    const current = () => (room ? store.state.groups : store.state.bots)[0]?.threadId;
    expect(current()).toBe("other");
    if (change.endsWith("reload")) await act(async () => store.dispatch({ type: "hydrate", bots: list.bots, groups: store.state.groups.map(g => ({ ...g, ...group })), sidebarOrder: { sectionOrder: [], itemOrder: {} } }));
    else if (change === "group deletion") await emit({ kind: "group.deleted", groupId: "g1" });
    else await emit(room ? { kind: "group", group } : { kind: "bot", bot: bot() });
    const expected = change === "group deletion" ? undefined : room ? "tg" : "tb1";
    expect(current()).toBe(expected);
    await act(async () => {
      answer(Response.json(room ? { group: target } : { bot: target }));
      if (landed) await landed;
    });
    expect(current()).toBe(expected);
    if (landed) expect(await landed).toBe(false);
  });

  it("remembers a pick made on cached rows before the first reply", async () => {
    window.location.href = "https://phone.example/";
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [bot(), bot("b2")], groups: [], selectedId: "b1" }));
    await mount();
    expect(store.state.bots).toHaveLength(2);
    await act(async () => store.dispatch({ type: "select", id: "b2" }));
    await act(async () => root.unmount());
    host.remove();
    await mount();
    expect(store.state.selectedId).toBe("b2");
  });

  it.each(["another window", "no cache"])("reloads the chat this window chose with %s", async (cache) => {
    await mount();
    await hello();
    await finish(0, "s:1");
    await act(async () => store.dispatch({ type: "select", id: "b2" }));
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem(SNAPSHOT_CACHE_KEY);
    await mount(cache === "another window");
    expect(store.state.selectedId).toBe("b2");
    await hello();
    await finish(0, "s:1");
    expect(store.state.selectedId).toBe("b2");
  });

  it("keeps earlier rows on a same-chat alert when the replay has expired", async () => {
    await mount();
    await hello();
    const answer = (at: number, rows: Message[]) => act(async () =>
      requests[at](Response.json({ bots: [{ ...bot("b1", rows), hasMore: true }], groups: [], cursor: `s:${at + 1}` })));
    await answer(0, [message("m2"), message("m3")]);
    await act(async () => store.dispatch({ type: "olderMessages", threadId: "tb1", before: "m2", messages: [message("m1")], hasMore: false }));
    await act(async () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
    await hello("s:2");
    await act(async () => openNotificationTarget(store.dispatch, { botId: "b1", threadId: "tb1" }, store.state, false, "tb1"));
    await answer(1, [message("m3"), message("m4")]);
    expect(store.state.bots[0]!.messages.map(row => row.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(store.state.bots[0]!.pageHead).toBe("m3");
    expect(store.state.bots[0]!.hasMore).toBe(false);
  });

  it("honors an alert after the missed switch lands but before React paints it", async () => {
    await mount();
    await hello();
    await finish(0, "s:1");
    await act(async () => {
      const old = store.state;
      const moved = { ...bot(), threadId: "other", tasks: [{ threadId: "tb1", title: "Work", createdAt: 1 }] };
      store.dispatch({ type: "botPatched", bot: moved });
      openNotificationTarget(store.dispatch, { botId: "b1", threadId: "tb1" }, old, false, "tb1");
    });
    expect(asked.filter(url => url.includes("/tasks/"))).toEqual(["/api/bots/b1/tasks/tb1"]);
  });

  const snapshot = (index: number, cursor: string, busy: boolean) => act(async () =>
    requests[index](Response.json({ bots: [{ ...bot(), busy }], groups: [], cursor })));

  it.each(["turn.started", "turn.retrying"])("keeps %s newer than the idle snapshot and clears it on the next idle snapshot", async (type) => {
    await mount();
    await hello();
    const event = { type, threadId: "tb1", turnId: "live", createdAt: new Date().toISOString() };
    await emit({ kind: "runtime", seq: 3, event }, "s:3");
    await snapshot(0, "s:2", false);
    expect(stream.signal.tb1).toBe(type === "turn.started" ? "started" : "retrying");
    await hello("s:4");
    await snapshot(1, "s:4", false);
    expect(stream.signal.tb1).toBeUndefined();
    await emit({ kind: "hello", resumed: true, cursor: "s:5" });
    await emit({ kind: "runtime", seq: 5, event: { type: "content.delta", threadId: "tb1", turnId: "next", streamKind: "assistant_text", delta: "Next" } }, "s:5");
    expect(stream.streaming.tb1).toBe("Next");
  });

  it("does not restart a turn already covered by an idle snapshot", async () => {
    await mount();
    await hello();
    const createdAt = new Date().toISOString();
    await emit({ kind: "turn.dispatch", seq: 2, threadId: "tb1", createdAt }, "s:2");
    await emit({ kind: "runtime", seq: 3, event: { type: "turn.started", threadId: "tb1", turnId: "old", createdAt } }, "s:3");
    await emit({ kind: "bot", seq: 4, bot: { ...bot(), busy: false } }, "s:4");
    await snapshot(0, "s:4", false);
    expect(stream.signal.tb1).toBeUndefined();
    expect(store.turnOrigin("tb1")).toBeUndefined();
  });

  it("preserves a retry through a busy snapshot and honors its completion", async () => {
    await mount();
    await hello();
    const event = { threadId: "tb1", turnId: "retry", createdAt: new Date().toISOString() };
    await emit({ kind: "runtime", seq: 2, event: { ...event, type: "turn.retrying" } }, "s:2");
    await snapshot(0, "s:2", true);
    await hello("s:3");
    await snapshot(1, "s:3", true);
    expect(stream.signal.tb1).toBe("retrying");
    await emit({ kind: "runtime", seq: 4, event: { ...event, type: "turn.completed" } }, "s:4");
    expect(stream.signal.tb1).toBeUndefined();
  });

  it.each(["text", "activity"] as const)("resets covered %s streams without clearing later deltas or replaying transcript state", async (kind) => {
    await mount(true);
    await hello();
    await emit({ kind: "runtime", seq: 2, event: { type: "content.delta", threadId: "tb1", streamKind: kind === "text" ? "assistant_text" : "reasoning_text", delta: "Old" } }, "s:2");
    const settled: Message = { ...message("m3"), role: "bot", kind, text: "Fresh snapshot" };
    await emit({ kind: "message", seq: 3, threadId: "tb1", message: { ...settled, text: "Older frame" } }, "s:3");
    await emit({ kind: "runtime", seq: 4, event: { type: "content.delta", threadId: "tb1", streamKind: "assistant_text", delta: "New" } }, "s:4");
    await finish(0, "s:4", [message("m1"), settled]);
    expect(stream.streaming.tb1).toBe("New");
    expect(stream.reasoning.tb1).toBeUndefined();
    expect(store.state.bots[0]!.messages.at(-1)?.text).toBe("Fresh snapshot");
  });

  it("cancels a covered deletion's profile write before its late response can restore the bot", async () => {
    await mount(true);
    await hello();
    const original = fetchMock.getMockImplementation()! as (url: string, init?: RequestInit) => Promise<Response>;
    let reply!: (response: Response) => void;
    let signal!: AbortSignal;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => url === "/api/bots/b1" && init?.method === "PATCH"
      ? new Promise<Response>((resolve) => { reply = resolve; signal = init.signal as AbortSignal; })
      : original(url, init));
    await act(async () => store.dispatch({ type: "updateBot", botId: "b1", patch: { name: "Edited" } }));
    await act(async () => vi.advanceTimersByTimeAsync(400));
    await emit({ kind: "bot.deleted", seq: 2, botId: "b1" }, "s:2");
    await act(async () => requests[0]!(Response.json({ bots: [bot("b2")], groups: [], cursor: "s:2" })));
    expect(store.state.bots.map((row) => row.id)).toEqual(["b2"]);
    await act(async () => reply(Response.json({ bot: { ...bot(), name: "Edited" } })));
    expect(store.state.bots.map((row) => row.id)).toEqual(["b2"]);
    expect(signal.aborted).toBe(true);
  });

  it("drops a deleted bot's kept memory, deleted here or on another device", async () => {
    await mount(true);
    await hello();
    await finish(0, "s:1");
    const kept = { text: "- Likes tea", truncated: false, topics: [] };
    rememberMemory("b1", kept);
    rememberMemory("b2", kept);
    await act(async () => store.dispatch({ type: "deleteBot", botId: "b1" }));
    expect(lastMemory("b1")).toBeNull();
    expect(lastMemory("b2")).toEqual(kept);
    await emit({ kind: "bot.deleted", seq: 2, botId: "b2" }, "s:2");
    expect(lastMemory("b2")).toBeNull();
  });

  it.each([ ["en", "Reconnecting"], ["ko", "다시 연결 중"] ] as const)("keeps the disconnected cue after HTTP-only hydration in %s", async (locale, reconnecting) => {
    applyLocale(locale);
    await mount(true);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await finish(0, "s:1");
    expect(store.state.hydrated).toBe(true);
    expect(store.state.connected).toBe(false);
    expect(host.textContent).toBe(reconnecting);
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(host.textContent).toBe(reconnecting);
    await act(async () => FakeEventSource.last.onopen?.());
    expect(host.textContent).toBe("");
  });

  it("asks for the list before the first drawing, for the stream before any view asks, and for what nobody looks at once the list is in", async () => {
    await mount(true);
    expect(asked.map((url) => url.split("?")[0])).toEqual(["/api/bots", "drawn", "/api/events", "/api/joined/rooms/r1"]);
    await finish(0, "s:1");
    expect(asked).toContain("/api/storage");
  });

  it("starts one remote snapshot before the stream opens", async () => {
    await mount();
    expect(botsCalls()).toHaveLength(1);
    expect(botsCalls()[0]![0]).toBe("/api/bots?messages=200");
    await act(async () => FakeEventSource.last.onopen?.());
    expect(botsCalls()).toHaveLength(1);
  });

  it("counts the wait before a first chat mounts on HTTP fallback", async () => {
    await mount();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await finish(0, "s:1");
    expect(host.textContent).toBe("Reconnecting");
    await act(async () => vi.advanceTimersByTimeAsync(2100));
    expect(host.textContent).toBe("Reconnecting");
  });

  it("keeps a first connection's deadlines when switching chats remounts the cue", async () => {
    const group = { id: "g1", threadId: "tg1", memberIds: ["b1"], messages: [] };
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [bot()], groups: [group], selectedId: "b1" }));
    await mount();
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(host.textContent).toBe("Updating");
    await act(async () => store.dispatch({ type: "select", id: "g1" }));
    expect(host.textContent).toBe("Updating");
    await act(async () => vi.advanceTimersByTimeAsync(7000));
    await act(async () => requests[0]!(Response.json({ bots: [bot()], groups: [group], cursor: "s:1" })));
    expect(host.textContent).toBe("Reconnecting");
    await act(async () => store.dispatch({ type: "select", id: "b1" }));
    expect(host.textContent).toBe("Reconnecting");
    await act(async () => vi.advanceTimersByTimeAsync(2100));
    expect(host.textContent).toBe("Reconnecting");
    await act(async () => FakeEventSource.last.onopen?.());
    expect(host.textContent).toBe("");
  });

  it("keeps a list from just before the hello and has the stream send what came since", async () => {
    await mount(true);
    await hello("s:5");
    await emit({ kind: "message", seq: 6, threadId: "tb1", message: message("m6") }, "s:6");
    await finish(0, "s:4");
    expect(store.state.hydrated).toBe(true);
    expect(botsCalls()).toHaveLength(1);
    expect(asked.filter((url) => url.startsWith("/api/events")).map((url) => new URL(url, "http://x").searchParams.get("since"))).toEqual([null, "s:4"]);
    await emit({ kind: "hello", resumed: true, cursor: "s:7" });
    await emit({ kind: "runtime", seq: 5, event: { type: "content.delta", threadId: "tb1", turnId: "t", streamKind: "assistant_text", delta: "Hi" } }, "s:5");
    await emit({ kind: "message", seq: 6, threadId: "tb1", message: message("m6") }, "s:6");
    await emit({ kind: "message", seq: 7, threadId: "tb1", message: message("m7") }, "s:7");
    expect(store.state.bots[0]!.messages.map((row) => row.id)).toEqual(["m1", "m6", "m7"]);
    expect(stream.streaming.tb1).toBe("Hi");
  });

  const text = (threadId: string, streamKind = "assistant_text") => ({ kind: "runtime", event: { type: "content.delta", threadId, turnId: "t", streamKind, delta: "Hi" } });
  const room = { id: "g1", name: "Room", threadId: "tg", memberIds: ["b1"], messages: [message("m2")] };
  it.each([
    ["thought before a line", "tb1", [text("tb1", "reasoning_text"), { kind: "message", threadId: "tb1", message: { ...message("m6"), steered: true } }]],
    ["reply in a chat that just opened", "t9", [{ kind: "bot", bot: { ...bot("b1", [message("m3")]), threadId: "t9" } }, text("t9")]],
    ["reply in a new group", "tg", [{ kind: "group", group: room }, text("tg")]],
    ["reply before a line in a group that just got busy", "tg", [{ kind: "group", group: { ...room, busyBotId: "b1" } }, text("tg"), { kind: "message", threadId: "tg", message: message("m6") }]],
  ])("keeps a %s when all of it was missed", async (_, threadId, frames) => {
    await mount();
    await hello();
    await finish(0, "s:1");
    await act(async () => { FakeEventSource.last.onerror!(); await vi.advanceTimersByTimeAsync(5_000); });
    await emit({ kind: "hello", resumed: true, cursor: `s:${1 + frames.length}` });
    for (const [i, frame] of frames.entries()) await emit({ ...frame, seq: 2 + i }, `s:${2 + i}`);
    const owner = [...store.state.bots, ...store.state.groups].find((chat) => chat.threadId === threadId)!;
    const { streaming, reasoning } = buffersForTurn(stream, threadId, owner.messages.at(-1)!.id);
    expect(streaming ?? reasoning).toBe("Hi");
  });

  it("loads the list again when the server cannot send what came since", async () => {
    await mount(true);
    await hello("s:5");
    await finish(0, "s:4");
    await hello("s:9");
    expect(botsCalls()).toHaveLength(2);
    await finish(1, "s:9", [message("m1"), message("m9")]);
    expect(store.state.bots[0]!.messages.map((row) => row.id)).toEqual(["m1", "m9"]);
  });

  it("reuses the in-flight fallback when hello validates its response", async () => {
    await mount(true);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await hello("s:5");
    await emit({ kind: "message", threadId: "tb1", message: message("m6") }, "s:6");
    await finish(0, "s:5");
    expect(botsCalls()).toHaveLength(1);
    expect(store.state.hydrated).toBe(true);
    expect(store.state.bots[0]!.messages.map((row) => row.id)).toEqual(["m1", "m6"]);
  });

  it("keeps a snapshot's newer bot over a frame already covered by its cursor", async () => {
    await mount(true);
    await hello("s:1");
    await emit({ kind: "bot", seq: 2, bot: { ...bot(), name: "Older frame" } }, "s:2");
    await finish(0, "s:3");
    expect(store.state.bots[0]!.name).toBe("Scout");
  });

  it("saves hydration and the latest selection without hiding the page", async () => {
    await mount();
    await hello(); await finish(0, "s:1");
    expect(localStorage.getItem(SNAPSHOT_CACHE_KEY)).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!).bots).toHaveLength(2);
    await act(async () => store.dispatch({ type: "select", id: "b2" }));
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!).selectedId).toBe("b2");
  });

  it("leaves the save to the page's next idle moment", async () => {
    let idle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (run: () => void) => { idle = run; return 1; });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    await mount();
    await hello(); await finish(0, "s:1");
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(localStorage.getItem(SNAPSHOT_CACHE_KEY)).toBeNull();
    idle!();
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!).bots).toHaveLength(2);
  });

  it("splits a cold save around pending input without changing the saved text", async () => {
    await mount();
    await hello();
    const key = "sk-proj-abcdefghijklmnop1234567890";
    const bots = Array.from({ length: 20 }, (_, n) => bot(`b${n + 1}`, Array.from({ length: 50 }, (_, i) => ({ ...message(`m${n * 50 + i}`), text: key }))));
    await act(async () => requests[0]!(Response.json({ bots, groups: [], cursor: "s:1" })));
    const clean = vi.spyOn(redact, "redactSecrets");
    let idle!: IdleRequestCallback;
    vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => { idle = run; return 1; });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    const saved = () => localStorage.getItem(SNAPSHOT_CACHE_KEY);
    const step = () => idle({ didTimeout: false, timeRemaining: () => clean.mock.calls.length < 50 ? 20 : 0 });
    step();
    expect(clean.mock.calls.length).toBeGreaterThan(0);
    expect(clean.mock.calls.length).toBeLessThan(1000);
    expect(saved()).toBeNull();
    const n = clean.mock.calls.length;
    Object.defineProperty(navigator, "scheduling", { configurable: true, value: { isInputPending: () => true } });
    try {
      idle({ didTimeout: false, timeRemaining: () => 20 });
      expect(clean.mock.calls.length).toBe(n);
    } finally { Reflect.deleteProperty(navigator, "scheduling"); }
    for (let i = 0; !saved() && i < 1001; i++) idle({ didTimeout: false, timeRemaining: () => 20 });
    const raw = saved();
    expect(raw).not.toBeNull();
    expect(raw).not.toContain(key);
    window.dispatchEvent(new Event("pagehide"));
    expect(saved()).toBe(raw);
  });

  it.each(["pagehide", "visibilitychange"])("never replaces a newer %s save after an interrupted idle slot", async event => {
    await mount();
    await hello(); await finish(0, "s:1");
    let idle!: IdleRequestCallback;
    vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => { idle = run; return 1; });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    idle({ didTimeout: false, timeRemaining: () => 0 });
    expect(localStorage.getItem(SNAPSHOT_CACHE_KEY)).toBeNull();
    await emit({ kind: "message", threadId: "tb1", message: message("m2") }, "s:2");
    if (event === "visibilitychange") vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    (event === "pagehide" ? window : document).dispatchEvent(new Event(event));
    const saved = localStorage.getItem(SNAPSHOT_CACHE_KEY);
    expect(saved).toContain('"m2"');
    idle({ didTimeout: false, timeRemaining: () => 20 });
    expect(localStorage.getItem(SNAPSHOT_CACHE_KEY)).toBe(saved);
  });

  it("keeps the cache redacted and capped when hydration schedules a save", async () => {
    await mount();
    await hello();
    const key = "sk-proj-abcdefghijklmnop1234567890";
    const messages = Array.from({ length: 70 }, (_, i) => ({ ...message(`m${i}`), text: key }));
    await finish(0, "s:1", messages);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    const raw = localStorage.getItem(SNAPSHOT_CACHE_KEY)!;
    expect(raw).not.toContain(key);
    expect(JSON.parse(raw).bots[0].messages).toHaveLength(50);
  });

  it("silently tolerates a blocked cache write after hydration", async () => {
    await mount();
    await hello(); await finish(0, "s:1");
    const storage = localStorage;
    const write = vi.fn(() => { throw new Error("quota"); });
    vi.stubGlobal("localStorage", { setItem: write, clear: () => storage.clear(), getItem: (key: string) => storage.getItem(key) });
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(store.state.hydrated).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    expect(storage.getItem(SNAPSHOT_CACHE_KEY)).toBeNull();
  });

  it.each([ ["en", "Updating"], ["ko", "업데이트 중"] ] as const)("uses a muted first-refresh cue in %s and keeps the real-drop cue", async (locale, updating) => {
    applyLocale(locale);
    await mount(true);
    await act(async () => vi.advanceTimersByTimeAsync(2100));
    expect(host.textContent).toBe(updating);
    expect(host.querySelector("svg")).toBeNull();
    await act(async () => FakeEventSource.last.onopen?.());
    await hello(); await finish(0, "s:1");
    expect(host.textContent).toBe("");
    await act(async () => FakeEventSource.last.onerror?.());
    await act(async () => vi.advanceTimersByTimeAsync(2100));
    expect(host.textContent).toBe(locale === "en" ? "Reconnecting" : "다시 연결 중");
  });

  it.each([ ["en", "Updating", "Reconnecting"], ["ko", "업데이트 중", "다시 연결 중"] ] as const)("shows the unreachable-PC cue after ten seconds in %s", async (locale, updating, reconnecting) => {
    applyLocale(locale);
    await mount(true);
    await act(async () => vi.advanceTimersByTimeAsync(9999));
    expect(host.textContent).toBe(updating);
    expect(host.querySelector("svg")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(host.textContent).toBe(reconnecting);
    expect(host.querySelector("svg")).not.toBeNull();
  });

  it.each(["bot", "group"])("sends the selected %s read receipt for covered frames without applying their older state", async (kind) => {
    await mount(true);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const reply: Message = { ...message("m2"), role: "bot" };
    const record = { ...bot(), name: "Fresh snapshot", unread: true, messages: [message("m1"), reply] };
    await hello();
    await emit({ kind: "message", seq: 2, threadId: record.threadId, message: reply }, "s:2");
    await emit({ kind, seq: 3, [kind]: { ...record, name: "Older frame" } }, "s:3");
    await act(async () => requests[0]!(Response.json({ bots: kind === "bot" ? [record] : [], groups: kind === "group" ? [record] : [], cursor: "s:3" })));
    const patch = fetchMock.mock.calls.find(([url, init]) => url === `/api/${kind === "bot" ? "bots" : "groups"}/b1` && init?.method === "PATCH");
    expect(patch).toBeDefined();
    expect(JSON.parse(patch![1].body)).toEqual({ unread: false, readAt: 2 });
    expect((kind === "bot" ? store.state.bots : store.state.groups)[0]!.name).toBe("Fresh snapshot");
  });

  it("applies a covered queue cancellation receipt after hydration", async () => {
    await mount(true);
    await hello();
    await act(async () => store.dispatch({ type: "pendingQueued", threadId: "tb1", queueId: "q1", text: "queued" }));
    await emit({ kind: "queue.cancelled", seq: 2, botId: "b1", sends: [{ threadId: "tb1", queueId: "q1" }] }, "s:2");
    await finish(0, "s:2");
    expect(store.state.pendingQueued.tb1).toBeUndefined();
  });

  it("settles a task resume at its event, while the list that covers it still loads", async () => {
    await mount(true);
    await hello();
    fetchMock.mockImplementation((url: string) => url.endsWith("/resume")
      ? Promise.resolve(Response.json({ pending: true }))
      : Promise.resolve(Response.json({})));
    const settled = vi.fn();
    const packet: TaskResumePacket = {
      v: 1, threadId: "tb1", botId: "b1", goal: "Draft", plan: [], completed: [], evidence: [], artifacts: [], blockers: [], nextAction: "Review",
      flushReason: "stop", updatedAt: 1, updatedBy: "harness", turnsAtWrite: 0,
    };
    await act(async () => store.dispatch({ type: "resumeTask", botId: "b1", packet, onSettled: settled }));
    expect(settled).not.toHaveBeenCalled();
    await emit({ kind: "task.resume", seq: 2, botId: "b1", threadId: "tb1" }, "s:2");
    expect(settled).toHaveBeenCalledExactlyOnceWith(null);
    await finish(0, "s:2");
    expect(settled).toHaveBeenCalledOnce();
  });
});
