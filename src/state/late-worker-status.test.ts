// @vitest-environment happy-dom
// The chat list leaves out the worker status of chats that are not open; it
// follows in its own reply and must end up where the full list would.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { workerRuns } from "@/lib/worker-runs";
import { initialState, reducer, StoreProvider, useStore, type AppState, type Bot, type Group, type Message } from "./store";

const session = (i: number) => `${i.toString(16).padStart(8, "0")}-0000-4000-a000-000000000000`;
const row = (i: number, parentId: string | null): Message => ({ id: `m${i}`, at: i, role: i % 2 ? "bot" : "user", kind: "text", text: `row ${i}`, parentId });
const launch = (i: number, parentId: string | null): Message => ({ ...row(i, parentId), role: "bot", kind: "launch", text: `Launched Job${i}\nSession: ${session(i)}` });
const report = (i: number, of: number, parentId: string | null): Message => ({ ...row(i, parentId), role: "bot", kind: "note", workerSessionId: session(of),
  text: `[pane ${session(of).slice(0, 8)}] [Job${of}] DONE Job${of} branch=local sha=12345678 dirty=no\nPlain: Finished.` });
// what the server projects from rows past the page: an open request and a report header
const waiting: Message = { id: "old-wait", at: 1, role: "bot", kind: "note", workerSessionId: session(7), workerPermission: "open",
  text: `[pane ${session(7).slice(0, 8)}] [Job7] PERMISSION: Review the request in the worker.` };
const settled: Message = { id: "old-done", at: 2, role: "bot", kind: "note", workerSessionId: session(9),
  text: `[pane ${session(9).slice(0, 8)}] [Job9] DONE Job9 branch=local sha=12345678 dirty=no\nPlain: Finished.` };
const server = [waiting, settled];

// a page of 200 rows with launches and one report in it
function page(): Message[] {
  const messages: Message[] = [];
  for (let i = 1000; i < 1200; i++) {
    const parentId = messages.at(-1)?.id ?? null;
    messages.push(i % 20 === 5 ? launch(i, parentId) : i === 1100 ? report(i, 1085, parentId) : row(i, parentId));
  }
  return messages;
}

const bot = (id: string, workerPermissions?: Message[]): Bot => {
  const messages = page();
  return { id, threadId: `thread-${id}`, name: id, title: "", description: "", notifications: true, color: "green", unread: false,
    modelSelection: { instanceId: "codex", model: "default" }, messages, hasMore: true, activeLeafId: messages.at(-1)!.id, ...(workerPermissions ? { workerPermissions } : { workerStatusLater: true }) };
};
const group = (workerPermissions?: Message[]): Group => ({ id: "g", threadId: "thread-g", name: "Room", memberIds: [], defaultResponder: { kind: "everyone" },
  bulletin: "", unread: false, messages: page(), hasMore: true, createdAt: 1, ...(workerPermissions ? { workerPermissions } : { workerStatusLater: true }) });
const hydrate = (state: AppState, bots: Bot[], groups: Group[]) =>
  reducer(state, { type: "hydrate", bots, groups, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
const late = (state: AppState, chat: Bot | Group) => reducer(state, { type: "workerStatus", threads: { [chat.threadId]: { workerPermissions: server, open: [] } } });
const shown = (chat: Bot | Group) => workerRuns(chat.messages, chat.workerPermissions).map((run) => [run.sessionId, run.state]);

describe("late worker status", () => {
  it("ends with the worker rows the full chat list gives, for bots and rooms", () => {
    const full = hydrate(initialState, [bot("open", server), bot("other", server)], [group(server)]);
    let next = hydrate(initialState, [bot("open", server), bot("other")], [group()]);
    expect(shown(next.bots[1]!)).not.toContainEqual([session(7), "waiting"]);
    next = late(next, next.bots[1]!);
    next = late(next, next.groups[0]!);
    expect(next.bots.map((chat) => chat.workerPermissions)).toEqual(full.bots.map((chat) => chat.workerPermissions));
    expect(next.groups[0]!.workerPermissions).toEqual(full.groups[0]!.workerPermissions);
    expect(shown(next.bots[1]!)).toContainEqual([session(7), "waiting"]);
    expect(shown(next.bots[1]!)).toEqual(shown(full.bots[1]!));
  });

  it("ends a wait on the page once the pane of a launch above the page closes", () => {
    const chat = bot("open", []);
    chat.messages.push({ ...waiting, id: "wait", at: 1300, parentId: chat.activeLeafId!, remoteWorker: true });
    chat.activeLeafId = "wait";
    const start: Message = { ...launch(7, null), remoteWorker: true };
    const patch = (state: AppState, open: boolean) => reducer(state, { type: "messagePatched", threadId: chat.threadId, message: { ...start, workerActivity: { state: open ? "waiting" : "ended", at: 1301, open } } });
    let state = patch(hydrate(initialState, [chat], []), true);
    expect(shown(state.bots[0]!)).toContainEqual([session(7), "waiting"]);
    state = patch(state, false);
    expect(shown(state.bots[0]!)).toContainEqual([session(7), "ended"]);
  });

  it("opens a chat before its status lands and shows the wait when it does", () => {
    let state = hydrate(initialState, [bot("open", server), bot("other")], []);
    state = reducer(state, { type: "select", id: "other" });
    expect(state.selectedId).toBe("other");
    expect(state.bots[1]!.messages).toHaveLength(200);
    state = late(state, state.bots[1]!);
    expect(shown(state.bots[1]!)).toContainEqual([session(7), "waiting"]);
  });

  it("keeps what a chat showed through a reconnect until its status lands, also when the chat grew meanwhile", () => {
    const full = hydrate(initialState, [bot("open", server), bot("other", server)], [group(server)]);
    const grown = bot("other");
    grown.messages = [...grown.messages.slice(1), row(1200, grown.activeLeafId!)];
    grown.activeLeafId = "m1200";
    let again = hydrate(full, [bot("open", server), grown], [group()]);
    expect(shown(again.bots[1]!)).toContainEqual([session(7), "waiting"]);
    expect(shown(again.groups[0]!)).toContainEqual([session(7), "waiting"]);
    again = late(late(again, again.bots[1]!), again.groups[0]!);
    expect(shown(again.bots[1]!)).toContainEqual([session(7), "waiting"]);
    // the wait ended while the page was away
    again = reducer(hydrate(again, [bot("open", server), bot("other")], []), { type: "workerStatus", threads: { "thread-other": { workerPermissions: [settled], open: [] } } });
    expect(shown(again.bots[1]!)).not.toContainEqual([session(7), "waiting"]);
  });

  it("shows a request on the page once the status says it waits, and never one that was settled further up", () => {
    const asked = (i: number, of: number): Message => ({ ...row(i, `m${i - 1}`), role: "bot", kind: "note", workerSessionId: session(of), workerPermission: "open", workerPermissionSettled: true,
      text: `[pane ${session(of).slice(0, 8)}] [Job${of}] PERMISSION: Review the request in the worker.` });
    const chat = bot("other");
    chat.messages = chat.messages.map((message) => message.id === "m1190" ? asked(1190, 50) : message.id === "m1191" ? asked(1191, 51) : message);
    let state = hydrate(initialState, [bot("open", server), chat], []);
    const waits = () => shown(state.bots[1]!).filter(([, status]) => status === "waiting").map(([id]) => id);
    expect(waits()).toEqual([]);
    const { workerPermissionSettled: _settled, ...real } = asked(1190, 50);
    state = reducer(state, { type: "workerStatus", threads: { "thread-other": { workerPermissions: [waiting, real], open: ["m1190"] } } });
    expect(waits().sort()).toEqual([session(7), session(50)]);
    const [open, closed] = state.bots[1]!.messages.filter((message) => message.workerPermission === "open");
    expect(open!.workerPermissionSettled).toBeUndefined();
    expect(closed!.workerPermissionSettled).toBe(true);
  });

  it("leaves a chat alone that moved to another branch or task while its status was read", () => {
    const start = hydrate(initialState, [bot("open", server), bot("other")], []);
    const rewound = reducer(start, { type: "threadActive", threadId: "thread-other", activeLeafId: "m1100", workerPermissions: [settled] });
    expect(late(rewound, rewound.bots[1]!)).toEqual(rewound);
    const switched = reducer(start, { type: "taskSwitched", bot: { ...bot("other", [settled]), threadId: "thread-next" } });
    expect(late(switched, switched.bots[1]!).bots[1]).toEqual(switched.bots[1]);
    expect(late(start, { ...bot("other"), threadId: "thread-next" })).toEqual(start);
  });
});

describe("the page asks for late status", () => {
  class FakeEventSource {
    static last: FakeEventSource;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    close = vi.fn();
    constructor() { FakeEventSource.last = this; }
  }
  let store: ReturnType<typeof useStore>;
  let unmount: (() => Promise<void>) | undefined;
  const hello = (cursor = "s:1") => act(async () => FakeEventSource.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor }), lastEventId: "" }));
  const mount = async (respond: (path: string, headers: Record<string, string>) => object | undefined) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      asked.push(String(url));
      // SAFETY: the store passes a plain header object.
      const body = respond(String(url), (init?.headers ?? {}) as Record<string, string>);
      return Response.json(body ?? {}, { status: body ? 200 : 404 });
    }));
    const root = createRoot(document.createElement("div"));
    unmount = () => act(async () => root.unmount());
    const Probe = () => { store = useStore(); return null; };
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
    await act(async () => FakeEventSource.last.onopen?.());
    await hello();
    await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
    return asked;
  };
  const waits = () => shown(store.state.bots[0]!).some(([id, status]) => id === session(7) && status === "waiting");
  afterEach(async () => {
    await unmount?.();
    unmount = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("shows a waiting helper after a start, through a reconnect and past a failed reply", async () => {
    let up = true;
    let answered = 0;
    const seen: boolean[] = [];
    const asked = await mount((path, headers) => {
      if (path.startsWith("/api/bots?")) return { bots: [headers["x-worker-status"] === "later" ? bot("other") : bot("other", server)], groups: [], cursor: up ? "s:1" : "s:2" };
      if (path !== "/api/bots/worker-status" || !up) return undefined;
      answered += 1;
      return { threads: { "thread-other": { workerPermissions: server, open: [] } } };
    });
    await vi.waitFor(() => expect(waits()).toBe(true));
    expect(asked.filter((path) => path === "/api/bots/worker-status")).toHaveLength(1);
    // the reconnect lists the chats again; its first status reply is lost
    up = false;
    await hello("s:2");
    await vi.waitFor(() => expect(asked.filter((path) => path === "/api/bots/worker-status")).toHaveLength(2));
    seen.push(waits());
    up = true;
    await vi.waitFor(() => { seen.push(waits()); expect(answered).toBe(2); }, { timeout: 5_000, interval: 20 });
    expect(waits()).toBe(true);
    expect(seen).not.toContain(false);
  });

  it("asks for the open chat's status with every list, also while it shows a saved one", async () => {
    const asks: Array<Record<string, string>> = [];
    await mount((path, headers) => {
      if (path === "/api/bots/worker-status") return { threads: {} };
      if (!path.startsWith("/api/bots?")) return undefined;
      asks.push(headers);
      return { bots: [bot("other", server)], groups: [] };
    });
    const first = asks.length;
    await act(async () => store.dispatch({ type: "select", id: "other" }));
    await hello();
    await vi.waitFor(() => expect(asks.length).toBeGreaterThan(first));
    expect(asks.at(-1)).toEqual({ "x-open-chat": "other", "x-worker-status": "later" });
  });

  it("takes the whole list of a 1.0.350 server and asks for nothing more", async () => {
    const asked = await mount((path) => path.startsWith("/api/bots?") ? { bots: [bot("other", server)], groups: [] } : undefined);
    expect(waits()).toBe(true);
    expect(asked).not.toContain("/api/bots/worker-status");
  });
});
