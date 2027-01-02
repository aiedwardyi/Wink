// @vitest-environment happy-dom
import { act, createElement, createRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GlassChat, type GlassChatHandle } from "@/glass/GlassChat";
import { forgetJoinedRoom } from "@/lib/joined-rooms";
import { useThreadMessage } from "@/lib/message-pages";
import type { TeamRoom } from "@/lib/team-rooms";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";
import { StoreProvider, useStore, type Action, type Bot, type Group, type Message } from "@/state/store";
import { ChatFindBar } from "./ChatFindBar";
import { ChatView } from "./ChatView";
import { CommandPalette } from "./CommandPalette";
import { GroupView } from "./GroupView";
import { JoinedRoomView } from "./JoinedRoomView";
import { SearchResults } from "./SearchResults";
import { TeamRoomView } from "./TeamRoomView";

class Stream {
  static last: Stream;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    Stream.last = this;
  }
}

const said = (i: number): Message => ({ id: `m${i}`, at: i, role: i % 2 ? "bot" : "user", kind: "text", text: `line ${i};` });
const step = (i: number): Message => ({ id: `s${i}`, at: 100 + i, role: "bot", kind: "activity", tool: { name: "Bash", ok: true, summary: "looked" } });
// a bot deep in its work: one spoken line, then only steps
const thread = [...Array.from({ length: 60 }, (_, i) => said(i)), ...Array.from({ length: 30 }, (_, i) => step(i))];
const tail = thread.slice(59);

// SAFETY: fixtures with the fields the views read; the rest stay unset.
const chat = { id: "a", threadId: "t", name: "A", title: "", description: "", notifications: false, color: "blue", unread: false, modelSelection: { instanceId: "i", model: "m" }, messages: tail, hasMore: true } as Bot;
// SAFETY: as above.
const group = { id: "g", threadId: "t", replying: [], replyDrafts: [], name: "Room", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: tail, hasMore: true } as Group;

const failed = () => new Response("{}", { status: 502 });
const pc = { up: true, run: "s", rows: thread, bots: [] as Bot[], groups: [] as Group[], asked: [] as string[], older: undefined as (() => Promise<Response>) | undefined };
let unmount = async () => {};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.querySelectorAll("[data-mid]").length * 40;
  });
  Object.assign(pc, { up: true, run: "s", rows: thread, bots: [chat], groups: [], asked: [], older: undefined });
});
afterEach(async () => {
  await unmount();
  forgetJoinedRoom("r1");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const opens = () => act(async () => Stream.last.onopen!());
const says = (resumed: boolean) => act(async () => Stream.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed, cursor: `${pc.run}:1` }), lastEventId: "" }));
const drops = async () => {
  pc.up = false;
  await act(async () => Stream.last.onerror!());
};
/** The PC answers again: after a restart as a new run, else where it stopped. */
const returns = async (restarted = true) => {
  pc.up = true;
  await pass(5000);
  if (restarted) pc.run = "r";
  await opens();
  await says(!restarted);
  await pass(2000);
};
const olderAsked = () => pc.asked.filter((path) => path.includes("before="));

/** Shows `view` once `show` is called, on a PC that has said hello. */
async function start(view: () => ReactNode, routes: (url: URL, init?: RequestInit) => unknown = () => undefined) {
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://pc");
    const before = url.searchParams.get("before");
    if (url.pathname === "/api/threads/t/messages" || url.pathname === "/api/search" || url.pathname.startsWith("/api/joined/")) pc.asked.push(url.pathname + url.search);
    if (before && pc.older) return pc.older();
    if (!pc.up) return failed();
    if (url.pathname === "/api/bots") return Response.json({ bots: pc.bots, groups: pc.groups, computerControl: {}, cursor: `${pc.run}:1` });
    const answer = routes(url, init);
    if (answer) return answer instanceof Response ? answer : Response.json(answer);
    const around = pc.rows.findIndex((message) => message.id === url.searchParams.get("around"));
    if (around >= 0) {
      const first = Math.max(0, around - Math.floor(Number(url.searchParams.get("limit")) / 2));
      return Response.json({ messages: pc.rows.slice(first, first + Number(url.searchParams.get("limit"))), hasMore: first > 0 });
    }
    if (url.pathname !== "/api/threads/t/messages" || !before) return Response.json({});
    const stop = pc.rows.findIndex((message) => message.id === before);
    const first = Math.max(0, stop - Number(url.searchParams.get("limit")));
    return Response.json({ messages: pc.rows.slice(first, stop), hasMore: first > 0 });
  }));
  let show = () => {};
  function View() {
    const [open, setOpen] = useState(false);
    show = () => setOpen(true);
    return open ? createElement(Shown) : null;
  }
  const Shown = () => view();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(View))));
  await opens();
  await says(false);
  await pass(500);
  return { host, show: () => act(async () => show()) };
}
const ChatOrRoom = () => {
  const { state } = useStore();
  return state.bots[0] ? createElement(ChatView, { bot: state.bots[0] }) : createElement(GroupView, { group: state.groups[0]! });
};

it.each((["chat", "room"] as const).flatMap((view) => [true, false].flatMap((restarted) => ["at once", "after the PC is back"].map((when) => [view, restarted ? "restarts" : "is away", when] as const))))(
  "shows the older lines of a %s opened while its PC %s, when the request fails %s", async (view, how, when) => {
    if (view === "room") Object.assign(pc, { bots: [], groups: [group] });
    const { host, show } = await start(ChatOrRoom);
    await drops();
    let fail = () => {};
    if (when !== "at once") {
      pc.older = () => new Promise((resolve) => { fail = () => resolve(failed()); });
      // the new stream is on its way, so nothing cuts the request short
      await pass(600);
    }
    await show();
    await pass(3000);
    expect(host.textContent).toContain("line 59;");
    expect(host.textContent).not.toContain("line 58;");
    await returns(how === "restarts");
    pc.older = undefined;
    const asked = olderAsked().length;
    await act(async () => fail());
    await pass(5000);
    expect(host.textContent).toContain("line 58;");
    expect(when === "at once" ? asked : olderAsked().length - asked).toBe(when === "at once" ? 2 : 1);
  });

it("asks for no older lines as the PC goes away, and once when it is back", async () => {
  const { host, show } = await start(ChatOrRoom);
  pc.older = async () => failed();
  await show();
  await pass(500);
  expect(olderAsked()).toHaveLength(1);
  await drops();
  await pass(3000);
  expect(olderAsked()).toHaveLength(1);
  pc.older = undefined;
  await returns(false);
  expect(olderAsked()).toHaveLength(2);
  expect(host.textContent).toContain("line 58;");
});

it("shows the older lines when the PC was away too briefly for the reconnecting line", async () => {
  let visibility: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const turn = (to: DocumentVisibilityState) => act(async () => { visibility = to; document.dispatchEvent(new Event("visibilitychange")); });
  const { host, show } = await start(ChatOrRoom);
  await turn("hidden");
  await turn("visible");
  await drops();
  await show();
  await pass(500);
  expect(host.textContent).not.toContain("line 58;");
  pc.up = true;
  await pass(1500);
  await opens();
  await says(true);
  await pass(2000);
  expect(host.textContent).toContain("line 58;");
  expect(olderAsked()).toHaveLength(2);
});

it("keeps the older lines of a chat opened before the returned PC's first page is in", async () => {
  const { host, show } = await start(ChatOrRoom);
  await drops();
  await pass(3000);
  Object.assign(pc, { up: true, run: "r" });
  await pass(5000);
  await opens();
  await show();
  await says(false);
  await pass(2000);
  expect(host.textContent).toContain("line 58;");
});

it("asks for nothing again when nothing failed", async () => {
  const { host, show } = await start(ChatOrRoom);
  await show();
  await pass(500);
  expect(host.textContent).toContain("line 58;");
  const asked = pc.asked.length;
  await drops();
  await pass(600);
  await returns(false);
  expect(pc.asked).toHaveLength(asked);
});

it("shows the older lines of a teammate's room once this PC is back", async () => {
  const entries = Array.from({ length: 60 }, (_, i) => ({ seq: i + 1, id: `e${i}`, at: i, author: { kind: "host", id: "host", name: "Host" }, text: `line ${i};` }));
  const { host, show } = await start(() => createElement(JoinedRoomView, { roomId: "r1" }), (url, init) => {
    if (url.pathname.endsWith("/older")) return pc.run === "r" ? { more: JSON.parse(String(init!.body)).before > 1 } : new Response("{}", { status: 502 });
    const shown = entries.slice(-(Number(url.searchParams.get("limit")) || 2));
    return url.pathname === "/api/joined/rooms/r1" && { room: { roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Guest" }, state: { roomName: "Team", host: "Host", people: [] }, entries: shown, hasMore: shown[0]!.seq > 1 } };
  });
  const older = () => pc.asked.filter((path) => path.endsWith("/older")).length;
  await show();
  await pass(500);
  expect(host.textContent).toContain("line 59;");
  expect(host.textContent).not.toContain("line 57;");
  expect(older()).toBe(1);
  await drops();
  await pass(600);
  expect(older()).toBe(1);
  await returns();
  expect(host.textContent).toContain("line 57;");
  expect(older()).toBe(2);
});

it.each([0, 250])("goes on to the older replies on the glasses once the PC is back, past %i steps", async (steps) => {
  pc.rows = [...Array.from({ length: 60 }, (_, i) => said(i)), ...Array.from({ length: steps }, (_, i) => step(i)), said(1001)];
  pc.bots = [{ ...chat, messages: pc.rows.slice(-1) }];
  const handle = createRef<GlassChatHandle>();
  const Glass = () => createElement(GlassChat, { bot: useStore().state.bots[0]!, ids: ["a"], pressed: false, reading: false, handle });
  const { host, show } = await start(() => createElement(Glass));
  await show();
  await drops();
  await act(async () => handle.current!.older());
  await pass(600);
  expect(host.querySelector('[data-glass="older"]')!.textContent).toContain("See 10 more");
  await returns(false);
  expect(host.querySelector('[data-glass="older"]')).toBeNull();
  expect(host.textContent).toContain("line 59;");
});

it("shows the last reply on the glasses when the newest page holds steps alone", async () => {
  pc.bots = [{ ...chat, messages: thread.slice(60) }];
  const Glass = () => createElement(GlassChat, { bot: useStore().state.bots[0]!, ids: ["a"], pressed: false, reading: false, handle: null });
  const { host, show } = await start(() => createElement(Glass));
  await show();
  await pass(500);
  expect(host.textContent).toContain("line 59;");
  expect(olderAsked()).toHaveLength(1);
});

it.each(["chat", "room"])("lands on a far line of a %s asked for while the PC was away", async (view) => {
  pc.rows = Array.from({ length: 1000 }, (_, i) => said(i));
  const messages = pc.rows.slice(-200);
  Object.assign(pc, view === "chat" ? { bots: [{ ...chat, messages }] } : { bots: [], groups: [{ ...group, messages }] });
  let dispatch!: (action: Action) => void;
  const Far = () => {
    dispatch = useStore().dispatch;
    return ChatOrRoom();
  };
  const { host, show } = await start(() => createElement(Far));
  await show();
  await drops();
  await act(async () => dispatch({ type: "focusMessage", threadId: "t", messageId: "m10" }));
  await pass(600);
  expect(host.textContent).not.toContain("line 10;");
  await returns(false);
  expect(host.textContent).toContain("line 10;");
  expect(pc.asked.filter((path) => path.includes("around=m10&"))).toHaveLength(2);
});

const hit = { messageId: "m10", threadId: "t", at: 10, row: 10, snippet: "line 10;", role: "user", kind: "text", name: "A", botId: "a", matchStart: 0, matchLength: 4, onActivePath: true };
it.each([
  ["the find bar", () => createElement(ChatFindBar, { threadId: "t", initialQuery: "line 10;", onClose: () => {} }), "1 of 1"],
  ["the sidebar", () => createElement(SearchResults, { query: "line 10;", onLanded: () => {} }), "line 10;"],
  ["the switcher", () => createElement(CommandPalette, {}), "line 10;"],
] as const)("finds in %s what was searched for while the PC was away", async (name, view, found) => {
  const { host, show } = await start(view, (url) => url.pathname === "/api/search" && { hits: [hit], more: false });
  await drops();
  await show();
  if (name === "the switcher") {
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })));
    const box = document.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "line 10;");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await pass(600);
  const searches = () => pc.asked.filter((path) => path.startsWith("/api/search")).length;
  expect(host.textContent).not.toContain(found);
  expect(searches()).toBe(1);
  await returns(false);
  expect(host.textContent).toContain(found);
  expect(searches()).toBe(2);
});

it("refreshes an open search once when a new snapshot replaces the chat", async () => {
  let snippet = hit.snippet;
  const { host, show } = await start(() => createElement(SearchResults, { query: "line", onLanded() {} }),
    (url) => url.pathname === "/api/search" && { hits: [{ ...hit, snippet }] });
  await show();
  expect(host.textContent).toContain("line 10;");
  await drops();
  snippet = "line changed";
  await returns();
  expect(host.textContent).toContain(snippet);
  expect(pc.asked.filter(path => path.startsWith("/api/search"))).toHaveLength(2);
});

it("shows a quoted line looked for while the PC was away", async () => {
  const Quote = () => createElement("p", null, useThreadMessage("t", "m10", undefined)?.text);
  const { host, show } = await start(() => createElement(Quote));
  await drops();
  await show();
  await pass(600);
  expect(host.textContent).toBe("");
  await returns(false);
  expect(host.textContent).toBe("line 10;");
});

it("keeps a team room's reader on their line when the PC restarts", async () => {
  // SAFETY: as above.
  pc.rows = Array.from({ length: 600 }, (_, i) => ({ ...said(i), roomEntryId: `e${i}`, author: { kind: "person", id: "p", name: "Sam" } }) as Message);
  pc.bots = [];
  pc.groups = [{ ...group, messages: pc.rows.slice(-200), hosted: { roomId: "h" }, room: { host: "Host", people: [{ id: "p", name: "Sam" }], online: [] } } as unknown as Group];
  const Room = () => createElement(TeamRoomView, { group: useStore().state.groups[0] as TeamRoom });
  const { host, show } = await start(() => createElement(Room), (url) => url.pathname.endsWith("/files-state") && { deleted: [], error: null });
  await show();
  const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }));
      pane.scrollTop = 0;
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await pass(100);
  }
  expect(host.textContent).toContain("line 150;");
  pc.rows = pc.rows.map((message) => message.id === "m150" ? { ...message, text: "line 150, edited;" } : message);
  await drops();
  await pass(600);
  await returns();
  expect(host.textContent).toContain("line 150, edited;");
  const shown = [...host.querySelectorAll("[data-mid]")].map((row) => Number(row.getAttribute("data-mid")!.slice(1)));
  expect(shown).toEqual(shown.map((_, i) => shown[0]! + i));
});

it("shows a cut reply and no work before the PC answers, and the saved line once", async () => {
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [{ ...chat, busy: true, activity: "working" }], groups: [], selectedId: "a", live: { t: "half a reply" } }));
  pc.up = false;
  const rows = [...tail, { id: "half", at: 200, role: "bot", kind: "text", text: "half a reply", stopped: true } satisfies Message];
  pc.bots = [{ ...chat, messages: rows }];
  const { host, show } = await start(ChatOrRoom);
  await show();
  expect(host.textContent).toContain("half a reply");
  expect(host.querySelector("[data-orbit-composer-stop]")).toBeNull();
  expect(host.textContent).not.toMatch(/Working|Preparing/);
  await returns();
  expect(host.textContent!.split("half a reply")).toHaveLength(2);
  expect(host.textContent).toContain("Stopped");
});

it("says that a bot works once the PC says so", async () => {
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [{ ...chat, busy: true, activity: "working" }], groups: [], selectedId: "a" }));
  pc.bots = [{ ...chat, busy: true, activity: "working" }];
  const { host, show } = await start(ChatOrRoom);
  await show();
  expect(host.querySelector("[data-orbit-composer-stop]")).not.toBeNull();
});
