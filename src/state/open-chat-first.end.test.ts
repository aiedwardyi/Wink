// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { liveReply } from "@/lib/turn-stage";
import { SNAPSHOT_CACHE_KEY } from "./snapshot-cache";
import { StoreProvider, useStore, useStreaming, visibleMessages, type Bot, type Group, type Message } from "./store";

const row = (thread: string, n: number, fields: Partial<Message> = {}): Message =>
  ({ id: thread + n, parentId: n ? thread + (n - 1) : null, at: 1_000 + n, role: "bot", kind: "text", text: thread + n, ...fields });
const rows = (thread: string, count: number, start = 0) => Array.from({ length: count }, (_, i) => row(thread, start + i));
const bot = (id: string, messages: Message[], fields: Partial<Bot> = {}) => {
  const threadId = fields.threadId ?? "t-" + id;
  return {
    id, name: id, threadId, busy: false,
    tasks: [{ threadId }],
    messages, hasMore: false,
    activeLeafId: fields.activeLeafId ?? messages.at(-1)?.id ?? null,
    ...fields,
  };
};
const group = (id: string, messages: Message[], fields: Partial<Group> = {}) => {
  const threadId = fields.threadId ?? "t-" + id;
  return { id, name: id, threadId, memberIds: ["a", "b"], messages, hasMore: false, ...fields };
};
const answer = (chat: ReturnType<typeof bot> | ReturnType<typeof group>, at: number) => {
  const { messages, hasMore, ...record } = chat;
  return { messages, hasMore, cursor: "s:" + at, chat: record };
};

type Ask = { path: string; answer: (body: object, status?: number) => Promise<void> };
class Line {
  static all: Line[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) { Line.all.push(this); }
}

let root: ReturnType<typeof createRoot>;
let store: ReturnType<typeof useStore>;
let stream: ReturnType<typeof useStreaming>;
let asks: Ask[];

const send = (frame: object, seq?: number) => act(async () =>
  Line.all.at(-1)!.onmessage?.({ data: JSON.stringify({ ...frame, ...(seq === undefined ? {} : { seq }) }), lastEventId: seq === undefined ? "" : "s:" + seq }),
);
const hello = (seq: number, resumed = false) => act(async () => {
  Line.all.at(-1)!.onopen?.();
  Line.all.at(-1)!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed, cursor: "s:" + seq }), lastEventId: "" });
});
const dropLine = async () => {
  const lines = Line.all.length;
  await act(async () => Line.all.at(-1)!.onerror?.());
  await vi.waitFor(() => expect(Line.all.length).toBe(lines + 1), { timeout: 5_000 });
};
const waitingFor = (part: string) => vi.waitFor(() => {
  const ask = asks.find(({ path }) => path.includes(part));
  expect(ask, part).toBeDefined();
  asks.splice(asks.indexOf(ask!), 1);
  return ask!;
});
const page = (thread: string) => waitingFor("/threads/" + thread + "/messages?limit=200");
const nextList = () => waitingFor("/api/bots?messages=200");
const chatOf = (id: string) => [...store.state.bots, ...store.state.groups].find((each) => each.id === id);
const shown = (id: string) => {
  const chat = chatOf(id);
  return chat && ("memberIds" in chat ? chat.messages : visibleMessages(chat)).map((each) => each.text);
};
const delta = (threadId: string, text: string, turnId = "turn-1") => ({
  kind: "runtime",
  event: { type: "content.delta", threadId, turnId, streamKind: "assistant_text", delta: text },
});
const started = (threadId: string, turnId: string) => ({
  kind: "runtime",
  event: { type: "turn.started", threadId, turnId, createdAt: new Date().toISOString() },
});
const flushFrames = () => act(async () => {
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
});

function Probe() {
  store = useStore();
  stream = useStreaming();
  return null;
}

async function open(selectedId: string, cached: { bots: ReturnType<typeof bot>[]; groups: ReturnType<typeof group>[] }) {
  asks = [];
  Line.all = [];
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ ...cached, selectedId }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Line);
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") return Promise.resolve(Response.json({ ok: true }));
    if (!/\/api\/bots\?messages=200|messages\?limit=200/.test(path)) return Promise.resolve(Response.json({ error: "not here" }, { status: 404 }));
    return new Promise<Response>((resolve) => {
      asks.push({
        path,
        answer: (body, status = 200) => act(async () => {
          const response = Response.json(body, { status });
          resolve(response);
          await vi.waitFor(() => expect(response.bodyUsed).toBe(true));
        }),
      });
    });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
}

afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("before the page (bot): an older rewind and already-loaded reply from before the page never take the newest lines off screen", async () => {
  const u0 = row("t-a", 0, { role: "user", text: "u0" });
  const b1 = { ...row("t-a", 1, { parentId: u0.id, text: "old answer" }), id: "b1-old" };
  const b2 = { ...row("t-a", 2, { parentId: u0.id, text: "newest answer" }), id: "b2-new" };
  const cached = { bots: [bot("a", [u0, b1], { activeLeafId: b1.id }), bot("b", [row("t-b", 0)])], groups: [] };
  await open("a", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", [u0, b1, b2], { activeLeafId: b2.id }), 13));
  expect(shown("a")).toEqual(["u0", "newest answer"]);

  // Frames from before the page was read (s:11..s:12) arrive after the page.
  await send({ kind: "thread", threadId: "t-a", activeLeafId: u0.id }, 11);
  await send({ kind: "message", threadId: "t-a", message: b2 }, 12);
  expect(shown("a")).toEqual(["u0", "newest answer"]);

  // An older first list lands and the stream replays from s:5 through s:13.
  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(13, true);
  await send({ kind: "thread", threadId: "t-a", activeLeafId: b1.id }, 8);
  await send({ kind: "thread", threadId: "t-a", activeLeafId: u0.id }, 11);
  await send({ kind: "message", threadId: "t-a", message: b2 }, 12);
  await send({ kind: "message", threadId: "t-b", message: row("t-b", 1) }, 13);
  expect(shown("a")).toEqual(["u0", "newest answer"]);
});

it("before the page (bot): an older edit re-sent from before the page never puts older words back", async () => {
  const u0 = row("t-a", 0, { role: "user", text: "u0" });
  const b1Cached = row("t-a", 1, { parentId: u0.id, text: "cached words" });
  const b1Older = { ...b1Cached, text: "older words" };
  const b1Final = { ...b1Cached, text: "final words" };
  const cached = { bots: [bot("a", [u0, b1Cached]), bot("b", [row("t-b", 0)])], groups: [] };
  await open("a", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", [u0, b1Final]), 13));
  expect(shown("a")).toEqual(["u0", "final words"]);

  await send({ kind: "message.patch", threadId: "t-a", message: b1Older }, 11);
  expect(shown("a")).toEqual(["u0", "final words"]);

  await send({ kind: "message.patch", threadId: "t-a", message: b1Final }, 12);
  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(13, true);
  await send({ kind: "message.patch", threadId: "t-a", message: b1Cached }, 8);
  await send({ kind: "message.patch", threadId: "t-a", message: b1Older }, 11);
  await send({ kind: "message.patch", threadId: "t-a", message: b1Final }, 12);
  await send({ kind: "message", threadId: "t-b", message: row("t-b", 1) }, 13);
  expect(shown("a")).toEqual(["u0", "final words"]);
});

it("before the page (bot): a held record frame from before the page never lets older records or an older list overwrite the open chat", async () => {
  const u0 = row("t-a", 0, { role: "user", text: "u0" });
  const b1 = { ...row("t-a", 1, { parentId: u0.id, text: "old branch" }), id: "b1-old" };
  const b2 = { ...row("t-a", 2, { parentId: u0.id, text: "newest branch" }), id: "b2-new" };
  const cached = { bots: [bot("a", [u0, b1], { activeLeafId: b1.id }), bot("b", [row("t-b", 0)])], groups: [] };
  await open("a", cached);
  const whole = await nextList();
  await hello(10);
  const mine = await page("t-a");
  const { messages: _m, hasMore: _h, ...oldRecord } = bot("a", [u0, b1], { busy: true, activeLeafId: b1.id });
  // Held before the page lands.
  await send({ kind: "bot", bot: oldRecord }, 11);
  await mine.answer(answer(bot("a", [u0, b1, b2], { busy: false, activeLeafId: b2.id }), 13));
  expect(shown("a")).toEqual(["u0", "newest branch"]);

  // An older record frame (s:12) and an older list (s:12) both predate the page (s:13).
  await send({ kind: "bot", bot: oldRecord }, 12);
  expect(shown("a")).toEqual(["u0", "newest branch"]);
  expect((chatOf("a") as Bot).busy).toBe(false);

  await whole.answer({ bots: [bot("a", [u0, b1], { busy: true, activeLeafId: b1.id }), bot("b", [row("t-b", 0)])], groups: [], cursor: "s:12" });
  expect(shown("a")).toEqual(["u0", "newest branch"]);
  expect((chatOf("a") as Bot).busy).toBe(false);
});

it("streamed words in between (bot): words of a reply already on the page never show it twice, while words after the page show at once", async () => {
  const u0 = row("t-a", 0, { role: "user", text: "u0" });
  const b1 = row("t-a", 1, { parentId: u0.id, text: "Already on the page" });
  const cached = { bots: [bot("a", [u0]), bot("b", [row("t-b", 0)])], groups: [] };
  await open("a", cached);
  const whole = await nextList();
  await hello(10);
  const mine = await page("t-a");
  await send(delta("t-a", "Already on the page"), 11);
  await send({ kind: "message", threadId: "t-a", message: b1 }, 12);
  await mine.answer(answer(bot("a", [u0, b1], { busy: true }), 12));
  await flushFrames();
  expect(shown("a")).toEqual(["u0", "Already on the page"]);
  expect(liveReply(stream, "t-a", b1.id)).toBeNull();

  await send(delta("t-a", "Next reply being written"), 13);
  await flushFrames();
  expect(liveReply(stream, "t-a", b1.id)?.text).toBe("Next reply being written");

  await whole.answer({ bots: [bot("a", [u0, b1], { busy: true }), bot("b", [row("t-b", 0)])], groups: [], cursor: "s:12" });
  await flushFrames();
  expect(liveReply(stream, "t-a", b1.id)?.text).toBe("Next reply being written");
});

it("version switched on the other device while the phone was away (bot): stays on the picked version across an older list replay", async () => {
  const u0 = row("t-a", 0, { role: "user", text: "u0" });
  const v1 = { ...row("t-a", 1, { parentId: u0.id, text: "version one" }), id: "v1" };
  const v2 = { ...row("t-a", 2, { parentId: u0.id, text: "version two" }), id: "v2" };
  const cached = { bots: [bot("a", [u0, v1], { activeLeafId: v1.id }), bot("b", [row("t-b", 0)])], groups: [] };
  await open("a", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", [u0, v1, v2], { activeLeafId: v2.id }), 13));
  expect(shown("a")).toEqual(["u0", "version two"]);

  // First list was read while the chat was still on v1; replay sends s:8..s:12 before the page.
  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(13, true);
  await send({ kind: "thread", threadId: "t-a", activeLeafId: v1.id }, 8);
  await send({ kind: "thread", threadId: "t-a", activeLeafId: v1.id }, 11);
  await send({ kind: "message", threadId: "t-a", message: v2 }, 12);
  await send({ kind: "message", threadId: "t-b", message: row("t-b", 1) }, 13);
  expect(shown("a")).toEqual(["u0", "version two"]);
});

it("both mixed (bot): before-page news does not undo the page and after-page edits and live words all show once", async () => {
  const u0 = row("t-a", 0, { role: "user", text: "u0" });
  const b1 = { ...row("t-a", 1, { parentId: u0.id, text: "old answer" }), id: "b1-old" };
  const b2Draft = { ...row("t-a", 2, { parentId: u0.id, text: "draft v2" }), id: "b2-new" };
  const b2Final = { ...b2Draft, text: "final v2" };
  const b2After = { ...b2Draft, text: "final v2 + after" };
  const cached = { bots: [bot("a", [u0, b1], { activeLeafId: b1.id }), bot("b", [row("t-b", 0)])], groups: [] };
  await open("a", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", [u0, b1, b2Final], { busy: true, activeLeafId: b2Final.id }), 14));
  expect(shown("a")).toEqual(["u0", "final v2"]);

  // Strictly ordered frames: s:11..s:14 predate the page, s:15..s:16 follow it.
  await send({ kind: "thread", threadId: "t-a", activeLeafId: u0.id }, 11);
  await send(delta("t-a", "draft v2"), 12);
  await send({ kind: "message", threadId: "t-a", message: b2Draft }, 13);
  await send({ kind: "message.patch", threadId: "t-a", message: b2Final }, 14);
  await send({ kind: "message.patch", threadId: "t-a", message: b2After }, 15);
  await send(delta("t-a", "live after page"), 16);
  await flushFrames();
  expect(shown("a")).toEqual(["u0", "final v2 + after"]);
  expect(liveReply(stream, "t-a", b2After.id)?.text).toBe("live after page");

  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(17, true);
  await send({ kind: "thread", threadId: "t-a", activeLeafId: u0.id }, 11);
  await send(delta("t-a", "draft v2"), 12);
  await send({ kind: "message", threadId: "t-a", message: b2Draft }, 13);
  await send({ kind: "message.patch", threadId: "t-a", message: b2Final }, 14);
  await send({ kind: "message.patch", threadId: "t-a", message: b2After }, 15);
  await send(delta("t-a", "live after page"), 16);
  await send(delta("t-a", " more"), 17);
  await flushFrames();
  expect(shown("a")).toEqual(["u0", "final v2 + after"]);
  expect(liveReply(stream, "t-a", b2After.id)?.text).toBe("live after page more");
});

it("before and after the page (group): older edits never put older words back while after-page lines and edits show at once", async () => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const g1Older = row("t-g", 1, { parentId: g0.id, text: "older group words" });
  const g1Final = { ...g1Older, text: "newest group words" };
  const g2 = row("t-g", 2, { parentId: g1Final.id, text: "after page group" });
  const g2Edited = { ...g2, text: "after page group edited" };
  const g3 = row("t-g", 3, { parentId: g2Edited.id, text: "after replay" });
  const cached = { bots: [bot("a", [row("t-a", 0)])], groups: [group("g", [g0])] };
  await open("g", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-g")).answer(answer(group("g", [g0, g1Final]), 13));
  expect(shown("g")).toEqual(["g0", "newest group words"]);

  await send({ kind: "message.patch", threadId: "t-g", message: g1Older }, 11);
  expect(shown("g")).toEqual(["g0", "newest group words"]);

  await send({ kind: "message.patch", threadId: "t-g", message: g1Final }, 12);
  await send({ kind: "message", threadId: "t-g", message: g2 }, 14);
  await send({ kind: "message.patch", threadId: "t-g", message: g2Edited }, 15);
  expect(shown("g")).toEqual(["g0", "newest group words", "after page group edited"]);

  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(16, true);
  await send({ kind: "message", threadId: "t-g", message: g1Older }, 8);
  await send({ kind: "message.patch", threadId: "t-g", message: g1Older }, 11);
  await send({ kind: "message.patch", threadId: "t-g", message: g1Final }, 12);
  await send({ kind: "message", threadId: "t-g", message: g2 }, 14);
  await send({ kind: "message.patch", threadId: "t-g", message: g2Edited }, 15);
  await send({ kind: "message", threadId: "t-g", message: g3 }, 16);
  expect(shown("g")).toEqual(["g0", "newest group words", "after page group edited", "after replay"]);
});

it("streamed words in between (group): streamed words of a settled reply never show twice while after-page words show at once", async () => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const g1 = row("t-g", 1, { parentId: g0.id, text: "Already in group page" });
  const cached = { bots: [bot("a", [row("t-a", 0)])], groups: [group("g", [g0])] };
  await open("g", cached);
  const whole = await nextList();
  await hello(10);
  const mine = await page("t-g");
  await send(delta("t-g", "Already in group page", "gt1"), 11);
  await send({ kind: "message", threadId: "t-g", message: g1 }, 12);
  await mine.answer(answer(group("g", [g0, g1]), 12));
  await flushFrames();
  expect(shown("g")).toEqual(["g0", "Already in group page"]);
  expect(liveReply(stream, "t-g", g1.id)).toBeNull();

  await send(delta("t-g", "Group typing live", "gt2"), 13);
  await flushFrames();
  expect(liveReply(stream, "t-g", g1.id)?.text).toBe("Group typing live");

  await whole.answer({ bots: [bot("a", [row("t-a", 0)])], groups: [group("g", [g0, g1])], cursor: "s:12" });
  await flushFrames();
  expect(liveReply(stream, "t-g", g1.id)?.text).toBe("Group typing live");
});

it("streamed words before the page (group parallel reply): replayed side-reply words from before the page never show a settled reply twice", async () => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const g1 = row("t-g", 1, { parentId: g0.id, text: "parallel reply", roomReplyId: "r1", from: { botId: "b", name: "b", color: "blue" } });
  const cached = { bots: [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])], groups: [group("g", [g0])] };
  await open("g", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-g")).answer(answer(group("g", [g0, g1]), 10));

  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(10, true);
  await send(delta("room-reply-r1", "parallel reply", "rt1"), 8);
  await send({ kind: "message", threadId: "t-g", message: g1 }, 9);
  await send({ kind: "message", threadId: "t-a", message: row("t-a", 1) }, 10);
  await flushFrames();
  expect(shown("g")).toEqual(["g0", "parallel reply"]);
  expect(stream.streaming["room-reply-r1"]).toBeUndefined();
});

it("saved after the page (group parallel reply): replayed side-reply words from before the hello never show the saved line twice", async () => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const g1 = row("t-g", 1, { parentId: g0.id, text: "Side preamble", roomReplyId: "r1", from: { botId: "b", name: "b", color: "blue" } });
  const cached = { bots: [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])], groups: [group("g", [g0])] };
  await open("g", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-g")).answer(answer(group("g", [g0], { replying: [{ id: "b", since: 1_000, slot: "room-reply-r1" }] }), 10));
  await send({ kind: "message", threadId: "t-g", message: g1 }, 12);
  expect(shown("g")).toEqual(["g0", "Side preamble"]);

  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(12, true);
  await send(delta("room-reply-r1", "Side preamble", "rt1"), 8);
  await send({ kind: "message", threadId: "t-g", message: g1 }, 12);
  await flushFrames();
  expect(shown("g")).toEqual(["g0", "Side preamble"]);
  expect(liveReply(stream, "room-reply-r1")).toBeNull();

  await send(delta("room-reply-r1", "Next words", "rt1"), 13);
  await flushFrames();
  expect(liveReply(stream, "room-reply-r1")?.text).toBe("Next words");
});

it("before the page (long group with hasMore): an older line above the page re-sent from before the page never lands at the bottom", async () => {
  const cached = { bots: [bot("a", [row("t-a", 0)])], groups: [group("g", [row("t-g", 0)])] };
  await open("g", cached);
  await nextList();
  await hello(10);
  const newest = rows("t-g", 200, 20);
  await (await page("t-g")).answer(answer(group("g", newest, { hasMore: true }), 13));
  expect(shown("g")!.at(-1)).toBe("t-g219");

  await send({ kind: "message", threadId: "t-g", message: row("t-g", 10) }, 11);
  expect(shown("g")!.length).toBe(200);
  expect(shown("g")!.at(-1)).toBe("t-g219");
});

it("chat between two bots (dm): before-page news never puts older words back or shows a line twice, and after-page news shows at once", async () => {
  const d0 = row("t-dm", 0, { role: "bot", text: "bot A asks", from: { botId: "a", name: "a", color: "blue" } });
  const d1Draft = row("t-dm", 1, { parentId: d0.id, text: "bot B answer", from: { botId: "b", name: "b", color: "green" } });
  const d1Older = { ...d1Draft, text: "bot B older" };
  const d1Final = { ...d1Draft, text: "bot B final" };
  const d2 = row("t-dm", 2, { parentId: d1Final.id, text: "bot A follow-up", from: { botId: "a", name: "a", color: "blue" } });
  const d2Edited = { ...d2, text: "bot A follow-up edited" };
  const dmCached = group("dm-ab", [d0], { threadId: "t-dm", dm: true });
  const cached = { bots: [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])], groups: [dmCached] };
  await open("dm-ab", cached);
  const whole = await nextList();
  await hello(10);
  const mine = await page("t-dm");
  await send(delta("t-dm", "bot B answer", "dt1"), 11);
  await send({ kind: "message", threadId: "t-dm", message: d1Draft }, 12);
  await mine.answer(answer(group("dm-ab", [d0, d1Final], { threadId: "t-dm", dm: true }), 14));
  await flushFrames();
  expect(shown("dm-ab")).toEqual(["bot A asks", "bot B final"]);
  expect(liveReply(stream, "t-dm", d1Final.id)).toBeNull();

  await send({ kind: "message.patch", threadId: "t-dm", message: d1Older }, 13);
  expect(shown("dm-ab")).toEqual(["bot A asks", "bot B final"]);

  await send({ kind: "message.patch", threadId: "t-dm", message: d1Final }, 14);
  await send({ kind: "message", threadId: "t-dm", message: d2 }, 15);
  await send({ kind: "message.patch", threadId: "t-dm", message: d2Edited }, 16);
  await send(delta("t-dm", "bot B typing", "dt2"), 17);
  await flushFrames();
  expect(shown("dm-ab")).toEqual(["bot A asks", "bot B final", "bot A follow-up edited"]);
  expect(liveReply(stream, "t-dm", d2Edited.id)?.text).toBe("bot B typing");

  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(18, true);
  await send(delta("t-dm", "bot B answer", "dt1"), 11);
  await send({ kind: "message", threadId: "t-dm", message: d1Draft }, 12);
  await send({ kind: "message.patch", threadId: "t-dm", message: d1Older }, 13);
  await send({ kind: "message.patch", threadId: "t-dm", message: d1Final }, 14);
  await send({ kind: "message", threadId: "t-dm", message: d2 }, 15);
  await send({ kind: "message.patch", threadId: "t-dm", message: d2Edited }, 16);
  await send(delta("t-dm", "bot B typing", "dt2"), 17);
  await send(delta("t-dm", " more", "dt2"), 18);
  await flushFrames();
  expect(store.state.selectedId).toBe("dm-ab");
  expect(shown("dm-ab")).toEqual(["bot A asks", "bot B final", "bot A follow-up edited"]);
  expect(liveReply(stream, "t-dm", d2Edited.id)?.text).toBe("bot B typing more");
});

it("[guard] after the page (bot): a new line, a changed line, another version picked on the other device, and live words all show at once and survive an older list replay", async () => {
  const u0 = row("t-a", 0, { role: "user", text: "u0" });
  const v1 = { ...row("t-a", 1, { parentId: u0.id, text: "v1" }), id: "v1" };
  const v2 = { ...row("t-a", 2, { parentId: u0.id, text: "v2" }), id: "v2" };
  const m3 = { ...row("t-a", 3, { parentId: v1.id, text: "new line" }), id: "m3" };
  const m3Changed = { ...m3, text: "changed line" };
  const m4 = { ...row("t-a", 4, { parentId: v2.id, text: "live words continuing" }), id: "m4" };
  const cached = { bots: [bot("a", [u0, v1], { activeLeafId: v1.id }), bot("b", [row("t-b", 0)])], groups: [] };
  await open("a", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", [u0, v1, v2], { activeLeafId: v1.id }), 10));

  await send({ kind: "message", threadId: "t-a", message: m3 }, 11);
  await send({ kind: "message.patch", threadId: "t-a", message: m3Changed }, 12);
  expect(shown("a")).toEqual(["u0", "v1", "changed line"]);

  await send({ kind: "thread", threadId: "t-a", activeLeafId: v2.id }, 13);
  expect(shown("a")).toEqual(["u0", "v2"]);

  await send(delta("t-a", "live words"), 14);
  await flushFrames();
  expect(liveReply(stream, "t-a", v2.id)?.text).toBe("live words");

  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(16, true);
  await send({ kind: "message", threadId: "t-a", message: m3 }, 11);
  await send({ kind: "message.patch", threadId: "t-a", message: m3Changed }, 12);
  await send({ kind: "thread", threadId: "t-a", activeLeafId: v2.id }, 13);
  await send(delta("t-a", "live words"), 14);
  await send(delta("t-a", " continuing"), 15);
  await send({ kind: "message", threadId: "t-a", message: m4 }, 16);
  await flushFrames();
  expect(shown("a")).toEqual(["u0", "v2", "live words continuing"]);
  expect(liveReply(stream, "t-a", m4.id)).toBeNull();
});

it("[guard] after the page (group): a new line, a changed line, and live words show at once and survive an older list replay", async () => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const g1 = row("t-g", 1, { parentId: g0.id, text: "from page" });
  const g2 = row("t-g", 2, { parentId: g1.id, text: "group new" });
  const g2Edited = { ...g2, text: "group edited" };
  const cached = { bots: [bot("a", [row("t-a", 0)])], groups: [group("g", [g0])] };
  await open("g", cached);
  const whole = await nextList();
  await hello(10);
  await (await page("t-g")).answer(answer(group("g", [g0, g1]), 10));

  await send({ kind: "message", threadId: "t-g", message: g2 }, 11);
  await send({ kind: "message.patch", threadId: "t-g", message: g2Edited }, 12);
  await send(delta("t-g", "group live"), 13);
  await flushFrames();
  expect(shown("g")).toEqual(["g0", "from page", "group edited"]);
  expect(liveReply(stream, "t-g", g2Edited.id)?.text).toBe("group live");

  await whole.answer({ ...cached, cursor: "s:5" });
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(14, true);
  await send({ kind: "message", threadId: "t-g", message: g2 }, 11);
  await send({ kind: "message.patch", threadId: "t-g", message: g2Edited }, 12);
  await send(delta("t-g", "group live"), 13);
  await send(delta("t-g", " more"), 14);
  await flushFrames();
  expect(shown("g")).toEqual(["g0", "from page", "group edited"]);
  expect(liveReply(stream, "t-g", g2Edited.id)?.text).toBe("group live more");
});

it.each([
  ["group", "g", {}, true],
  ["group whose bot is done", "g", {}, false],
  ["chat between two bots", "dm-ab", { dm: true }, true],
])("dropped before a line was saved (%s): a fresh start shows it once, and the next reply starts anew", async (_kind, id, fields, busy) => {
  const thread = "t-" + id;
  const m0 = row(thread, 0, { role: "user", text: "m0" });
  const m1 = row(thread, 1, { parentId: m0.id, text: "Answer text", from: { botId: "a", name: "a", color: "blue" } });
  const working = { ...fields, busyBotId: "b", working: true };
  const bots = [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])];
  await open(id, { bots, groups: [group(id, [m0], fields)] });
  const whole = await nextList();
  await hello(10);
  await (await page(thread)).answer(answer(group(id, [m0, m1], working), 13));
  await send(delta(thread, "Answer text", "t1"), 11);
  await flushFrames();
  await dropLine();

  await hello(15);
  const now = group(id, [m0, m1], busy ? working : fields);
  await (await page(thread)).answer(answer(now, 15));
  await whole.answer({ bots, groups: [now], cursor: "s:15" });
  await flushFrames();
  expect(shown(id)).toEqual(["m0", "Answer text"]);
  expect(liveReply(stream, thread, m1.id)).toBeNull();

  await send(delta(thread, "Next reply", "t2"), 16);
  await flushFrames();
  expect(liveReply(stream, thread, m1.id)?.text).toBe("Next reply");
}, 10_000);

it.each([["works on", { busyBotId: "b", working: true }], ["is done", {}]])("dropped in the middle of a line (group not on screen): a fresh start clears its words when the bot %s", async (_state, now) => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const bots = [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])];
  const before = { bots, groups: [group("g", [g0], { busyBotId: "b", working: true })] };
  await open("a", before);
  await hello(10);
  await (await nextList()).answer({ ...before, cursor: "s:10" });
  await send(delta("t-g", "Half a "), 11);
  await flushFrames();
  expect(stream.streaming["t-g"]).toBe("Half a ");
  await dropLine();

  await hello(15);
  await (await nextList()).answer({ bots, groups: [group("g", [g0], now)], cursor: "s:15" });
  await flushFrames();
  expect(stream.streaming["t-g"]).toBeUndefined();
}, 10_000);

it("dropped in the middle of a parallel reply (group): a fresh start begins its words anew", async () => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const working = group("g", [g0], { replying: [{ id: "b", since: 1_000, slot: "room-reply-r1" }] });
  const bots = [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])];
  await open("g", { bots, groups: [working] });
  const whole = await nextList();
  await hello(10);
  await (await page("t-g")).answer(answer(working, 10));
  await send(delta("room-reply-r1", "Half a line"), 11);
  await flushFrames();
  await dropLine();

  await hello(15);
  await (await page("t-g")).answer(answer(working, 15));
  await send(delta("room-reply-r1", "Next words"), 16);
  await whole.answer({ bots, groups: [working], cursor: "s:15" });
  await flushFrames();
  expect(liveReply(stream, "room-reply-r1")?.text).toBe("Next words");
}, 10_000);

const working = { busyBotId: "b", working: true };
const atWork: [string, string, (rows: Message[]) => ReturnType<typeof bot> | ReturnType<typeof group>, string?][] = [
  ["bot", "t-a", (rows) => bot("a", rows, { busy: true })],
  ["group", "t-g", (rows) => group("g", rows, working)],
  ["chat between two bots", "t-dm-ab", (rows) => group("dm-ab", rows, { dm: true, ...working })],
];
const listOf = (chat: ReturnType<typeof bot> | ReturnType<typeof group>) => "memberIds" in chat
  ? { bots: [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])], groups: [chat] }
  : { bots: [chat, bot("b", [row("t-b", 0)])], groups: [] };

it.each(atWork)("dropped in one reply and back in the next (%s): the next reply's words show as they come", async (_kind, thread, chat) => {
  const ask = row(thread, 0, { role: "user", text: "ask" });
  const first = row(thread, 1, { parentId: ask.id, text: "First answer" });
  const before = chat([ask]), now = chat([ask, first]);
  await open(before.id, listOf(before));
  const whole = await nextList();
  await hello(10);
  await (await page(thread)).answer(answer(before, 10));
  await send(started(thread, "turn-1"), 11);
  await send(delta(thread, "First", "turn-1"), 12);
  await flushFrames();
  await dropLine();

  await hello(15);
  await (await page(thread)).answer(answer(now, 15));
  await whole.answer({ ...listOf(now), cursor: "s:15" });
  await send(delta(thread, "Second", "turn-2"), 16);
  await flushFrames();
  expect(liveReply(stream, thread, first.id)?.text).toBe("Second");
}, 10_000);

it.each([...atWork, ["parallel reply", "t-g", (rows: Message[]) => group("g", rows, { replying: [{ id: "b", since: 1_000, slot: "room-reply-r1" }] }), "room-reply-r1"] as (typeof atWork)[number]])("dropped while words still type out (%s): a fresh start shows none of the rest", async (_kind, thread, chat, slot = thread) => {
  vi.useFakeTimers();
  const ask = row(thread, 0, { role: "user", text: "ask" });
  const long = row(thread, 1, { parentId: ask.id, text: "A".repeat(400) });
  const before = chat([ask]), now = chat([ask, long]);
  await open(before.id, listOf(before));
  const whole = await nextList();
  await hello(10);
  await (await page(thread)).answer(answer(now, 13));
  await send(started(slot, "turn-1"), 11);
  await send(delta(slot, long.text!, "turn-1"), 12);
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  await dropLine();

  await hello(15);
  await (await page(thread)).answer(answer(now, 15));
  await whole.answer({ ...listOf(now), cursor: "s:15" });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(stream.streaming[slot]).toBeUndefined();
}, 10_000);

it("[guard] dropped in the middle of a line (group): a line that resumes keeps every typed word", async () => {
  const g0 = row("t-g", 0, { role: "user", text: "g0" });
  const working = { bots: [bot("a", [row("t-a", 0)]), bot("b", [row("t-b", 0)])], groups: [group("g", [g0], { busyBotId: "b", working: true })] };
  await open("g", working);
  const whole = await nextList();
  await hello(10);
  await (await page("t-g")).answer(answer(working.groups[0]!, 10));
  await send(delta("t-g", "Half "), 11);
  await whole.answer({ ...working, cursor: "s:10" });
  await send(delta("t-g", "a "), 12);
  await flushFrames();
  await dropLine();

  await hello(13, true);
  await send(delta("t-g", "line"), 13);
  await flushFrames();
  expect(liveReply(stream, "t-g", g0.id)?.text).toBe("Half a line");
}, 10_000);
