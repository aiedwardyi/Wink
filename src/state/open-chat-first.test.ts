// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoomTitle } from "@/components/RoomTitle";
import { arrivalNonce, resetArrivalGlow } from "@/lib/arrival-glow";
import * as call from "@/lib/call";
import { botDraftId, setDraft, storedDraft } from "@/lib/drafts";
import * as phone from "@/lib/phone-swipe";
import { speaker } from "@/lib/tts";
import { unreadReplyCount } from "@/lib/unread";
import { SNAPSHOT_CACHE_KEY } from "./snapshot-cache";
import { openNotificationTarget, StoreProvider, useStore, useStreaming, visibleMessages, type Bot, type Group, type Message } from "./store";
import { createOpenChatFirst } from "./open-chat-first";

const row = (thread: string, n: number, fields: Partial<Message> = {}): Message =>
  ({ id: thread + n, parentId: n ? thread + (n - 1) : null, at: 1_000 + n, role: "bot", kind: "text", text: thread + n, ...fields });
const rows = (thread: string, count: number) => Array.from({ length: count }, (_, n) => row(thread, n));
const bot = (id: string, count: number, fields: Partial<Bot> = {}) => {
  const threadId = fields.threadId ?? "t-" + id;
  const tasks = ["t-" + id, "t-" + id + "2"].map(threadId => ({ threadId, title: threadId, createdAt: 1 }));
  return { id, name: id, threadId, busy: false, tasks, messages: rows(threadId, count), hasMore: false, activeLeafId: threadId + (count - 1), ...fields };
};
const group = (count: number) => ({ id: "g", name: "g", threadId: "t-g", memberIds: ["a"], messages: rows("t-g", count), hasMore: false });
const list = (at: number, a = 1, fields: object = {}) => ({ bots: [bot("a", a), bot("b", 1)], groups: [group(1)], cursor: "s:" + at, ...fields });

type Ask = { path: string; answer: (body: object, status?: number) => Promise<void>; fail: () => Promise<void> };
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

const send = (frame: object, seq?: number) => act(async () => Line.all.at(-1)!.onmessage?.({ data: JSON.stringify({ ...frame, seq }), lastEventId: seq === undefined ? "" : "s:" + seq }));
const hello = (seq: number, resumed = false) => act(async () => {
  Line.all.at(-1)!.onopen?.();
  Line.all.at(-1)!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed, cursor: "s:" + seq }), lastEventId: "" });
});
const waitingFor = (part: string) => vi.waitFor(() => {
  const ask = asks.find(({ path }) => path.includes(part));
  expect(ask, part).toBeDefined();
  asks.splice(asks.indexOf(ask!), 1);
  return ask!;
});
const page = (thread: string) => waitingFor("/threads/" + thread + "/messages?limit=200");
const nextList = () => waitingFor("/api/bots?messages=200");
const shown = (id: string) => {
  const chat = [...store.state.bots, ...store.state.groups].find((each) => each.id === id);
  return chat && ("memberIds" in chat ? chat.messages : visibleMessages(chat)).map((each) => each.text);
};
const texts = (thread: string, count: number) => rows(thread, count).map((each) => each.text);
const answer = (chat: Bot | Group | ReturnType<typeof bot> | ReturnType<typeof group>, at: number) => {
  const { messages, hasMore, ...record } = chat;
  return { messages, hasMore, cursor: "s:" + at, chat: record };
};

function Probe() {
  store = useStore();
  stream = useStreaming();
  const room = store.state.groups.find(chat => chat.id === store.state.selectedId);
  return room?.hosted ? createElement(RoomTitle, { name: room.name, threadId: room.threadId, guests: room.visitors }) : null;
}

async function open(selectedId = "a", cached: object = list(0)) {
  asks = [];
  Line.all = [];
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ ...cached, selectedId }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Line);
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") return Promise.resolve(Response.json({ ok: true }));
    if (!/\/api\/bots\?messages=200|messages\?limit=200/.test(path)) return Promise.resolve(Response.json({ error: "not here" }, { status: 404 }));
    return new Promise<Response>((resolve, reject) => {
      asks.push({
        path,
        answer: (body, status = 200) => act(async () => {
          const response = Response.json(body, { status });
          resolve(response);
          await vi.waitFor(() => expect(response.bodyUsed).toBe(true));
        }),
        fail: () => act(async () => reject(new TypeError("Failed to fetch"))),
      });
    });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  return host;
}

afterEach(async () => {
  await act(async () => root.unmount());
  resetArrivalGlow();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function replyOnPage(kind: "bot" | "group" | "dm" = "bot", role: Message["role"] = "bot") {
  const speak = vi.spyOn(speaker, "speak").mockResolvedValue(undefined);
  const buzz = vi.spyOn(phone, "hapticTick").mockImplementation(() => {});
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const direct = kind === "bot";
  const chat = direct ? bot("a", 2, { speakReplies: true, unread: true }) : { ...group(2), dm: kind === "dm", unread: true };
  const { id, threadId } = chat;
  await open(id);
  await hello(10);
  const mine = await page(threadId), whole = await nextList();
  const reply = Object.assign(chat.messages[1]!, { role });
  const live = async (seq = 11, imported = false) => {
    await send({ kind: "message", threadId, message: reply, imported }, seq);
    await send({ kind: direct ? "bot" : "group", [direct ? "bot" : "group"]: answer(chat, 12).chat }, seq + 1);
  };
  const reads = () => vi.mocked(fetch).mock.calls.flatMap(([path, init]) =>
    path === `/api/${direct ? "bots" : "groups"}/${id}` && init?.method === "PATCH" ? [JSON.parse(String(init.body))] : []);
  return { speak, buzz, id, reply, reads, live, mine, whole, chat, draw: () => mine.answer(answer(chat, 12)), finish: () => whole.answer(list(10)) };
}

it.each(["before", "after"])("reads a live reply aloud once when its event arrives %s the page", async order => {
  const { speak, reply, live, draw, finish } = await replyOnPage();
  if (order === "after") await draw();
  await live();
  if (order === "before") await draw();
  await finish();
  await live();
  expect(shown("a")).toEqual(texts("t-a", 2));
  expect(speak.mock.calls.map(([text]) => text)).toEqual([reply.text]);
});

it.each(["bot", "group", "dm"] as const)("marks the visible %s reply read once when its event trails the page", async kind => {
  const { id, reply, reads, live, draw, finish } = await replyOnPage(kind);
  await draw();
  await live();
  await finish();
  await live();
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }]);
  expect([...store.state.bots, ...store.state.groups].find(chat => chat.id === id)?.unread).toBe(false);
});

it.each([12, 13])("keeps the reply read when the list was taken at %i", async at => {
  const { chat, reads, reply, live, draw, whole } = await replyOnPage();
  await live();
  await draw();
  await whole.answer(list(at, 2, { bots: [chat, bot("b", 1)] }));
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }]);
  expect(store.state.bots[0].unread).toBe(false);
});

it("speaks, buzzes and marks one reply read when a line split it in two", async () => {
  const { mine, whole, reads, speak, buzz } = await replyOnPage();
  const chat = bot("a", 1, { speakReplies: true });
  await mine.answer(answer(chat, 10));
  await whole.answer(list(10, 1, { bots: [chat] }));
  const post = (n: number, fields: object) => send({ kind: "message", threadId: "t-a", message: { ...row("t-a", n), replyTurnId: "turn", ...fields } }, 10 + 2 * n);
  await post(1, { role: "user", text: "Winter", steered: true });
  await post(2, { text: "Maple", replySource: "commentary", beforeLine: true });
  await send({ kind: "bot", bot: { id: "a", threadId: "t-a", busy: true } }, 15);
  await post(3, { text: "Snow", replySource: "final_answer" });
  await send({ kind: "bot", bot: { id: "a", threadId: "t-a", unread: true } }, 17);
  expect.soft(speak.mock.calls.map(([text]) => text)).toEqual(["Snow"]);
  expect.soft(buzz).toHaveBeenCalledOnce();
  expect.soft(unreadReplyCount(true, undefined, store.state.bots[0].messages)).toBe(1);
  expect(reads()).toEqual([{ unread: false, readAt: 1_003 }]);
});

it("speaks, buzzes and marks a reply read once when its events trail the newer list", async () => {
  const { chat, reads, reply, live, mine, whole, speak, buzz } = await replyOnPage();
  await mine.answer(answer(bot("a", 1, { speakReplies: true }), 10));
  await whole.answer(list(12, 2, { bots: [chat, bot("b", 1)] }));
  expect(speak).not.toHaveBeenCalled();
  await live();
  await live();
  expect(shown("a")).toEqual(texts("t-a", 2));
  expect(speak).toHaveBeenCalledOnce();
  expect(buzz).toHaveBeenCalledOnce();
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }]);
  expect(store.state.bots[0].unread).toBe(false);
});

it("sends one read mark when the page has the reply but the badge follows it", async () => {
  const { chat, reads, reply, live, mine, finish } = await replyOnPage();
  await mine.answer(answer({ ...chat, unread: false }, 11));
  await live();
  await finish();
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }]);
  expect(store.state.bots[0].unread).toBe(false);
});

it("marks a reply read when the list brings its badge between the two events", async () => {
  const { chat, reads, reply, mine, whole } = await replyOnPage();
  await mine.answer(answer({ ...chat, unread: false }, 11));
  await send({ kind: "message", threadId: "t-a", message: reply }, 11);
  await whole.answer(list(12, 2, { bots: [chat, bot("b", 1)] }));
  await send({ kind: "bot", bot: answer(chat, 12).chat }, 12);
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }]);
  expect(store.state.bots[0].unread).toBe(false);
});

it("marks a reply read when a resumed line brings it again", async () => {
  const { chat, reads, reply, mine, finish } = await replyOnPage();
  await mine.answer(answer(bot("a", 1), 10));
  await finish();
  await hello(12, true);
  await send({ kind: "message", threadId: "t-a", message: reply, replayed: true }, 11);
  await send({ kind: "bot", bot: answer(chat, 12).chat, replayed: true }, 12);
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }]);
});

it("keeps the chat read when the person answers ahead of the newer list", async () => {
  const { chat, reads, reply, live, draw, whole } = await replyOnPage();
  await live();
  await draw();
  const next = row("t-a", 2, { role: "user", text: "and then?" });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, threadId: "t-a", message: next }));
  await act(async () => store.dispatch({ type: "send", botId: "a", text: next.text! }));
  expect(shown("a")).toEqual([...texts("t-a", 2), next.text]);
  await whole.answer(list(13, 2, { bots: [chat, bot("b", 1)] }));
  expect(store.state.bots[0].unread).toBe(false);
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }]);
});

const away = async (messages: Message[], fields: Partial<Bot> = {}) => {
  const chat = bot("a", 1, { unread: true, messages, activeLeafId: messages.at(-1)!.id, ...fields });
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await hello(20);
  await (await page("t-a")).answer(answer(chat, 20));
  await (await nextList()).answer(list(20, 1, { bots: [chat, bot("b", 1)] }));
};
const byHand = (reply: Message, last = reply.id) => ({ unread: true, readAt: reply.at! - 1, unreadFromId: reply.id, unreadAfterId: last });
const question = (n: number) => row("t-a", n, { kind: "options", text: undefined, card: { title: "Which one?", subtitle: "", options: ["1", "2"] } });

const routine = (status: "waiting" | "completed", finishedAt?: number) => row("t-a", 0, { kind: "routine.run", routineRun: { runId: "r", routineId: "r", routineName: "Tide", status, finishedAt } });

it.each<[string, (read: Message[]) => Message[], (reply: Message) => Partial<Bot>]>([
  ["a question that comes", (read) => [...read, question(2)], () => ({})],
  ["a question after your own line that comes", (read) => [...read, row("t-a", 2, { role: "user" }), question(3)], () => ({})],
  ["your own mark that comes", (read) => read, byHand],
  ["your own mark above your line that comes", (read) => [...read, row("t-a", 2, { role: "user" })], byHand],
  ["a routine further up that ends", ([, reply]) => [routine("completed", reply!.at! + 1), reply!], () => ({})],
  ["a routine further up that asks", ([, reply]) => [routine("waiting"), reply!], ({ at }) => ({ readAt: at })],
])("keeps the dot of %s after the last read reply while the window is behind another", async (_name, now, mark) => {
  const { chat, reads, reply, live, draw, finish } = await replyOnPage();
  await live();
  await draw();
  await finish();
  await away(now(chat.messages), mark(reply));
  expect(store.state.bots[0].unread).toBe(true);
  expect(reads().filter(({ unread }) => unread === false)).toEqual([{ unread: false, readAt: reply.at }]);
});

it.each<[string, Partial<Message>, boolean]>([
  ["an answer", {}, false],
  ["an answer from another PC", {}, true],
  ["a question", { kind: "options", text: undefined, card: { title: "Which one?", subtitle: "", options: ["1", "2"] } }, false],
  ["a snag", { kind: "activity", text: undefined, tool: { name: "error: no room", ok: false } }, false],
])("reads %s that comes after your own mark on the chat in front", async (_name, fields, imported) => {
  const { chat, reads, reply, mine, whole } = await replyOnPage();
  const mark = byHand(chat.messages[0]!);
  Object.assign(reply, fields);
  await mine.answer(answer(bot("a", 1, mark), 10));
  await send({ kind: "message", threadId: "t-a", message: reply, imported }, 11);
  await whole.answer(list(12, 2, { bots: [{ ...chat, ...mark }, bot("b", 1)] }));
  await send({ kind: "bot", bot: { ...answer(chat, 12).chat, ...mark } }, 12);
  expect(store.state.bots[0].unread).toBe(false);
  expect(reads().map(({ unread }) => unread)).toEqual([false]);
});

it("keeps a chat you marked unread when its badges come again", async () => {
  const { chat, reads, reply, live, draw, finish } = await replyOnPage();
  await live();
  await draw();
  await finish();
  await act(async () => store.dispatch({ type: "markUnread", botId: "a" }));
  await live();
  await send({ kind: "bot", bot: { ...answer(chat, 12).chat, ...byHand(reply) } }, 12);
  expect(store.state.bots[0].unread).toBe(true);
  expect(reads()).toEqual([{ unread: false, readAt: reply.at }, byHand(reply)]);
});

it.each<[string, Partial<Message>[]]>([
  ["an answer", []],
  ["a question below the answer", [question(2)]],
])("keeps your own mark on the open chat that ends in %s, also after the window was away", async (_name, below) => {
  const { chat, reply, reads, mine, whole } = await replyOnPage();
  const read = { ...chat, messages: [...chat.messages, ...below] as Message[], activeLeafId: "t-a" + (1 + below.length), unread: false };
  await mine.answer(answer(read, 12));
  await whole.answer(list(12, 1, { bots: [read, bot("b", 1)] }));
  const mark = byHand(reply, read.activeLeafId);
  await act(async () => store.dispatch({ type: "markUnread", botId: "a" }));
  await send({ kind: "bot", bot: { ...answer(read, 13).chat, ...mark } }, 13);
  expect(store.state.bots[0].unread).toBe(true);
  await act(async () => void window.dispatchEvent(new Event("focus")));
  await act(async () => store.dispatch({ type: "select", id: "b" }));
  expect(store.state.bots[0].unread).toBe(true);
  expect(reads()).toEqual([mark]);
  await act(async () => store.dispatch({ type: "select", id: "a" }));
  expect(store.state.bots[0].unread).toBe(false);
  expect(reads()).toEqual([mark, { unread: false }]);
});

const snag = (n: number) => row("t-a", n, { kind: "activity", text: undefined, tool: { name: "error: no room", ok: false } });
describe.each<[string, Partial<Bot>]>([
  ["nothing", { messages: [], activeLeafId: undefined }],
  ["only your line", { messages: [row("t-a", 0, { role: "user" })] }],
  ["an error", { messages: [row("t-a", 0), snag(1)], activeLeafId: "t-a1" }],
  ["an answer, with a newer version beside it", { messages: [row("t-a", 0), row("t-a", 1, { parentId: null })], activeLeafId: "t-a0" }],
])("your own mark on a chat that ends in %s", (_name, fields) => {
  const chat = bot("a", 1, { unread: false, ...fields });
  const load = async (mark: object, selected = "a") => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const marked = { ...chat, ...mark } as typeof chat;
    sessionStorage.clear();
    await open(selected, list(0, 1, { bots: [marked, bot("b", 1)] }));
    await hello(10);
    await (await page("t-" + selected)).answer(answer(selected === "a" ? marked : bot("b", 1), 10));
    await (await nextList()).answer(list(10, 1, { bots: [marked, bot("b", 1)] }));
  };
  const reads = () => vi.mocked(fetch).mock.calls.flatMap(([path, init]) => path === "/api/bots/a" && init?.method === "PATCH" ? [JSON.parse(String(init.body))] : []);
  const look = () => act(async () => void window.dispatchEvent(new Event("focus")));
  const unread = () => store.state.bots[0].unread;
  const mark = async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await load({});
    await act(async () => store.dispatch({ type: "markUnread", botId: "a" }));
    return reads()[0];
  };

  it("stays, here and on the other PC that has it open, until the chat is opened", async () => {
    const saved = await mark();
    await send({ kind: "bot", bot: { ...answer(chat, 11).chat, ...saved } }, 11);
    await look();
    expect(unread()).toBe(true);
    await act(async () => root.unmount());
    await load({});
    await send({ kind: "bot", bot: { ...answer(chat, 11).chat, ...saved } }, 11);
    await look();
    expect(unread()).toBe(true);
    expect(reads()).toEqual([]);
    await act(async () => store.dispatch({ type: "select", id: "a" }));
    expect(unread()).toBe(false);
    await send({ kind: "bot", bot: answer(chat, 12).chat }, 12);
    expect(unread()).toBe(false);
  });

  it("goes when a page loads with the chat in front, at the first look", async () => {
    const saved = await mark();
    await act(async () => root.unmount());
    await load(saved);
    expect(unread()).toBe(false);
    expect(reads()).toEqual([{ unread: false }]);
    await act(async () => root.unmount());
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await load(saved);
    expect(unread()).toBe(true);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await look();
    expect(unread()).toBe(false);
    await act(async () => root.unmount());
    await load(saved, "b");
    await look();
    expect(unread()).toBe(true);
    expect(reads()).toEqual([]);
  });
});

it("counts every reply missed after a line from a PC whose clock runs ahead", async () => {
  const { chat, reads, reply, mine, finish } = await replyOnPage();
  reply.at = 3_600_000;
  await mine.answer(answer(bot("a", 1), 10));
  await finish();
  await send({ kind: "message", threadId: "t-a", message: reply, imported: true }, 11);
  await away([...chat.messages, row("t-a", 2), row("t-a", 3)]);
  expect(store.state.bots[0].unread).toBe(true);
  expect(reads()).toEqual([]);
});

it.each(["before", "after", "without"])("clears the badge of a teammate's line that comes %s the group's page", async order => {
  const { chat, reads, live, draw, mine, whole } = await replyOnPage("group", "user");
  if (order === "after") await draw();
  await live();
  if (order === "before") await draw();
  if (order === "without") await mine.fail();
  await whole.answer(list(order === "without" ? 12 : 10, 1, order === "without" ? { groups: [chat] } : {}));
  expect(shown("g")).toEqual(texts("t-g", 2));
  expect(store.state.groups[0].unread).toBe(false);
  expect(reads()).toEqual([{ unread: false }]);
});

it.each(["bot", "group", "dm"] as const)("buzzes once for a live %s reply already on the page", async kind => {
  const { buzz, live, draw, finish } = await replyOnPage(kind);
  await draw();
  await finish();
  await live();
  await live();
  expect(buzz).toHaveBeenCalledOnce();
});

it("speaks two held replies in order when the page only has the first", async () => {
  const { speak, live, draw, finish } = await replyOnPage();
  await live();
  await send({ kind: "message", threadId: "t-a", message: row("t-a", 2) }, 13);
  await draw();
  await finish();
  expect(speak.mock.calls.map(([text]) => text)).toEqual(["t-a1", "t-a2"]);
});

it("lights the chat the person left without marking it read", async () => {
  const { id, reads, live, draw, finish } = await replyOnPage();
  await act(async () => store.dispatch({ type: "select", id: "b" }));
  await draw();
  await finish();
  await live();
  expect(arrivalNonce(id)).toBeGreaterThan(0);
  expect(reads()).toEqual([]);
  expect(store.state.selectedId).toBe("b");
});

it.each(["old", "imported"])("keeps an %s reply on the page quiet", async kind => {
  const { speak, buzz, reads, live, draw, finish } = await replyOnPage();
  await draw();
  await live(kind === "old" ? 9 : 11, kind === "imported");
  await finish();
  expect(speak).not.toHaveBeenCalled();
  expect(buzz).not.toHaveBeenCalled();
  expect(reads()).toEqual(kind === "old" ? [] : [{ unread: false }]);
});

it("leaves speech to the call when the page already holds a reply", async () => {
  const { speak, live, draw, finish } = await replyOnPage();
  vi.spyOn(call, "currentCall").mockReturnValue("b");
  await live();
  await draw();
  await finish();
  expect(speak).not.toHaveBeenCalled();
});

it("keeps the draft and live reply across two switches while the list is still on its way", async () => {
  const { live, draw } = await replyOnPage();
  const draft = botDraftId("a", "t-a");
  setDraft(localStorage, draft, "다시 확인해 주세요");
  await draw();
  await live();
  await act(async () => store.dispatch({ type: "select", id: "b" }));
  await (await page("t-b")).answer(answer(bot("b", 1), 12));
  await act(async () => store.dispatch({ type: "select", id: "a" }));
  expect(store.state.selectedId).toBe("a");
  expect(storedDraft(draft)).toBe("다시 확인해 주세요");
  expect(shown("a")).toEqual(texts("t-a", 2));
});

it.each([
  ["a bot", "a", bot("a", 4), "t-a"],
  ["a group", "g", group(4), "t-g"],
  ["another task of a bot", "a", bot("a", 4, { threadId: "t-a2" }), "t-a2"],
])("draws %s from its own page, moves it, and leaves it alone when the older list lands", async (_name, id, chat, thread) => {
  const old = thread === "t-a2" ? { bots: [bot("a", 1, { threadId: thread }), bot("b", 1)], groups: [group(1)], cursor: "s:0" } : list(0);
  await open(id, old);
  await hello(10);
  const whole = await nextList();
  await (await page(thread)).answer(answer(chat, 12));
  expect(shown(id)).toEqual(texts(thread, 4));
  await send({ kind: "message", threadId: thread, message: row(thread, 4) }, 13);
  await send({ kind: "message", threadId: "t-b", message: row("t-b", 1) }, 14);
  expect(shown(id)).toEqual(texts(thread, 5));
  await whole.answer({ ...old, cursor: "s:11" });
  expect(shown(id)).toEqual(texts(thread, 5));
  expect(shown("b")).toEqual(texts("t-b", 2));
  await send({ kind: "message", threadId: thread, message: row(thread, 5) }, 15);
  expect(shown(id)).toEqual(texts(thread, 6));
});

it.each(["after", "before", "on the page", "after a newer list"])("keeps a confirmed correction while the bot works (echo %s)", async order => {
  const threadId = "t-a";
  const working = bot("a", 2, { busy: true, workingThreadId: threadId });
  const older = list(10, 2, { bots: [working, bot("b", 1)] });
  await open("a", older);
  await hello(10);
  const whole = await nextList(), mine = await page(threadId);
  const correction = row(threadId, 2, { role: "user", text: "Use the second one", steered: true, sendId: "correct" });
  const echo = () => send({ kind: "message", threadId, message: correction }, order === "after a newer list" ? 12 : 11);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, threadId, message: correction, steered: true }, { status: 202 }));
  await act(async () => store.dispatch({ type: "send", botId: "a", threadId, sendId: correction.sendId, text: correction.text! }));
  const lines = [...texts(threadId, 2), correction.text];
  expect(shown("a")).toEqual(lines);
  if (order === "before") await echo();
  await mine.answer(order === "on the page"
    ? answer({ ...working, activeLeafId: correction.id, messages: [...working.messages, correction] }, 11)
    : answer(working, 10));
  if (order === "after a newer list") await whole.answer({ ...older, cursor: "s:11" });
  expect.soft(shown("a")).toEqual(lines);
  if (order !== "before") await echo();
  await send({ kind: "message", threadId, message: row(threadId, 3) }, 13);
  if (order !== "after a newer list") await whole.answer(older);
  expect(shown("a")).toEqual([...lines, "t-a3"]);
  expect(store.state.bots[0].messages.filter(message => message.sendId === correction.sendId)).toHaveLength(1);
});

it("keeps new lines away from the active branch, without bringing back a cached line", async () => {
  const chat = bot("a", 2) as Bot;
  const first = row("t-a", 2, { parentId: "t-a0", role: "user", steered: true });
  const next = row("t-a", 3);
  const draw = vi.fn();
  const opening = createOpenChatFirst({
    chats: () => ({ bots: [{ ...chat, messages: [...chat.messages, first, next] }], groups: [] }),
    waiting: () => true, fetchPage: async () => answer(bot("a", 1), 10), draw,
    held: [], handle: vi.fn(), cover: vi.fn(), covered: vi.fn(),
  });
  opening.reset("s:10");
  await opening.ask(chat);
  expect(draw.mock.calls[0][0].messages.map((message: Message) => message.id)).toEqual(["t-a0", first.id, next.id]);
  expect(draw.mock.calls[0][0].activeLeafId).toBe("t-a0");
});

it("keeps a group's new lines in place even when the page already has one of them", async () => {
  const chat = group(1) as Group;
  const current = { ...chat, messages: rows("t-g", 4) };
  const draw = vi.fn();
  const opening = createOpenChatFirst({
    chats: () => ({ bots: [], groups: [current] }), waiting: () => true,
    fetchPage: async () => answer({ ...chat, messages: [current.messages[0], current.messages[2]] }, 12), draw,
    held: [], handle: vi.fn(), cover: vi.fn(), covered: vi.fn(),
  });
  opening.reset("s:10");
  await opening.ask(chat);
  expect(draw.mock.calls[0][0].messages.map((message: Message) => message.id)).toEqual(current.messages.map(message => message.id));
});

it("keeps what came before the page and drops nothing that came with it", async () => {
  await open();
  await hello(10);
  const mine = await page("t-a");
  await send({ kind: "message", threadId: "t-a", message: row("t-a", 3) }, 11);
  await send({ kind: "thread", threadId: "t-a", activeLeafId: "t-a3" }, 12);
  await send({ kind: "message", threadId: "t-a", message: row("t-a", 4) }, 13);
  await mine.answer(answer(bot("a", 5), 13));
  expect(shown("a")).toEqual(texts("t-a", 5));
});

it("drops the guest notice and pinned folder when the other PC stops sharing and unpins", async () => {
  const room = { ...group(1), hosted: { roomId: "team" } };
  const shared = { ...room, visitors: { since: 80, here: 1 }, pinnedCwd: "/desk" };
  const older = list(10, 1, { groups: [shared] });
  const host = await open("g", older);
  expect(Boolean(host.querySelector("[data-guests-read]"))).toBe(true);
  await hello(10);
  const fresh = answer(room, 11);
  await send({ kind: "group", group: fresh.chat }, 11);
  await (await page(room.threadId)).answer(fresh);
  expect.soft(Boolean(host.querySelector("[data-guests-read]"))).toBe(false);
  await (await nextList()).answer(older);
  expect.soft(Boolean(host.querySelector("[data-guests-read]"))).toBe(false);
  expect(store.state.groups[0].pinnedCwd).toBeUndefined();
});

it.each([true, false])("takes bot options from the page only with a full record (record = %s)", async full => {
  const old = bot("a", 1, { speakReplies: true, unreadFromId: "t-a0", voice: "old" });
  await open("a", list(10, 1, { bots: [old, bot("b", 1)] }));
  await hello(10);
  await (await page("t-a")).answer(full ? answer(bot("a", 1), 11) : { messages: rows("t-a", 1), hasMore: false });
  const { speakReplies, unreadFromId, voice } = store.state.bots[0];
  expect([speakReplies, unreadFromId, voice]).toEqual(full ? [undefined, undefined, undefined] : [true, "t-a0", "old"]);
});

it("holds a group's line for the one above it across the list", async () => {
  await open("g");
  await hello(10);
  const whole = await nextList();
  await (await page("t-g")).answer(answer({ ...group(3), hasMore: true }, 10));
  await send({ kind: "message", threadId: "t-g", message: row("t-g", 4), imported: true }, 11);
  await whole.answer(list(10));
  await send({ kind: "message", threadId: "t-g", message: row("t-g", 3), imported: true }, 12);
  await send({ kind: "thread", threadId: "t-g", activeLeafId: "t-g4" }, 13);
  expect(shown("g")).toEqual(texts("t-g", 5));
});

it("keeps your place and moves no face when the person scrolled up before the list", async () => {
  await open();
  await hello(10);
  const whole = await nextList(), motion = JSON.stringify(store.state.mascotMotion);
  const chat = bot("a", 6, { busy: true, unread: true, hasMore: true });
  await (await page("t-a")).answer(answer({ ...chat, messages: chat.messages!.slice(3) }, 10));
  expect(JSON.stringify(store.state.mascotMotion)).toBe(motion);
  await act(async () => store.dispatch({ type: "olderMessages", threadId: "t-a", before: "t-a3", messages: rows("t-a", 3), hasMore: false }));
  await whole.answer(list(10));
  expect(shown("a")).toEqual(texts("t-a", 6));
  expect(store.state.bots[0].pageHead).toBe("t-a3");
});

it("opens the chat of a tapped alert ahead of the list", async () => {
  await open("b");
  await act(async () => openNotificationTarget(store.dispatch, { botId: "a", threadId: "t-a" }, store.state));
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", 3), 10));
  expect(store.state.selectedId).toBe("a");
  expect(shown("a")).toEqual(texts("t-a", 3));
});

it("draws the chat the person changes to, and the one left stays whole", async () => {
  await open();
  await hello(10);
  const first = await page("t-a"), whole = await nextList();
  await act(async () => store.dispatch({ type: "select", id: "b" }));
  await (await page("t-b")).answer(answer(bot("b", 3), 10));
  await first.answer(answer(bot("a", 3), 10));
  expect([shown("a"), shown("b")]).toEqual([texts("t-a", 3), texts("t-b", 3)]);
  await whole.answer(list(10));
  expect([shown("a"), shown("b")]).toEqual([texts("t-a", 3), texts("t-b", 3)]);
});

it("ends a turn that stopped between the two answers", async () => {
  await open();
  await hello(10);
  const whole = await nextList();
  await (await page("t-a")).answer(answer(bot("a", 3, { busy: true }), 10));
  expect(store.state.bots.find(({ id }) => id === "a")!.busy).toBe(true);
  await act(async () => store.dispatch({ type: "interrupt", botId: "a" }));
  await send({ kind: "runtime", event: { type: "turn.completed", threadId: "t-a", ok: false } }, 11);
  const { messages: _, hasMore: __, ...idle } = bot("a", 3);
  await send({ kind: "bot", bot: idle }, 12);
  await whole.answer({ ...list(10, 3), bots: [bot("a", 3, { busy: true }), bot("b", 1)] });
  expect(store.state.bots.find(({ id }) => id === "a")!.busy).toBe(false);
});

it("keeps the chat live when the list fails, and asks again on the next line", async () => {
  await open();
  await hello(10);
  const whole = await nextList();
  await (await page("t-a")).answer(answer(bot("a", 3), 10));
  await whole.fail();
  await send({ kind: "message", threadId: "t-a", message: row("t-a", 3) }, 11);
  expect(shown("a")!.slice(0, 3)).toEqual(texts("t-a", 3));
  await vi.waitFor(() => expect(asks.length + Line.all.length).toBeGreaterThan(1), { timeout: 5_000 });
  await hello(20);
  await (await page("t-a")).answer(answer(bot("a", 6), 20));
  expect(shown("a")).toEqual(texts("t-a", 6));
}, 10_000);

it("asks for no page once the list is there", async () => {
  const chat = bot("a", 3) as Bot;
  const fetchPage = vi.fn(async () => ({ messages: chat.messages, cursor: "s:11" }));
  const first = createOpenChatFirst({ chats: () => ({ bots: [chat], groups: [] }), waiting: () => true, fetchPage, draw: vi.fn(), held: [], handle: vi.fn(), cover: vi.fn(), covered: vi.fn() });
  first.reset("s:10");
  first.keep({ bots: [chat], groups: [], cursor: "s:10" });
  await first.ask(chat);
  expect(fetchPage).not.toHaveBeenCalled();
  first.reset("s:20");
  await first.ask(chat);
  expect(fetchPage).toHaveBeenCalledOnce();
});

it("leaves the list's rows alone when the page lands after it", async () => {
  await open();
  await hello(10);
  const mine = await page("t-a");
  await (await nextList()).answer(list(12, 4));
  await mine.answer(answer(bot("a", 3), 11));
  expect(shown("a")).toEqual(texts("t-a", 4));
});

for (const chat of [bot("a", 2, { busy: true }), { ...group(2), working: true }]) {
  const { id, threadId } = chat;
  const latest = (count: number, fields: object = {}) => list(12, count, id === "a"
    ? { bots: [{ ...bot("a", count), ...fields }, bot("b", 1)] }
    : { groups: [{ ...group(count), ...fields }] });

  it("keeps the finished reply from a newer list across a fresh connection in " + threadId, async () => {
    await open(id);
    await hello(10);
    await (await page(threadId)).answer(answer(chat, 10));
    expect(shown(id)).toEqual(texts(threadId, 2));
    await (await nextList()).answer(latest(3));
    expect.soft(shown(id)).toEqual(texts(threadId, 3));
    await act(async () => Line.all.at(-1)!.onerror?.());
    await vi.waitFor(() => expect(Line.all.length).toBe(2), { timeout: 5_000 });
    await hello(12);
    expect(shown(id)).toEqual(texts(threadId, 3));
  }, 10_000);

  it("keeps scrolled history above the newer list in " + threadId, async () => {
    await open(id);
    await hello(10);
    await (await page(threadId)).answer(answer({ ...chat, hasMore: true, messages: chat.messages.slice(1) }, 10));
    await act(async () => store.dispatch({ type: "olderMessages", threadId, before: threadId + 1, messages: rows(threadId, 1), hasMore: false }));
    await (await nextList()).answer(latest(3, { hasMore: true, messages: rows(threadId, 3).slice(1) }));
    expect(shown(id)).toEqual(texts(threadId, 3));
    expect([...store.state.bots, ...store.state.groups].find(c => c.id === id)?.hasMore).toBe(false);
  });

  it("leaves out a line deleted before the newer list in " + threadId, async () => {
    await open(id);
    await hello(10);
    const gone = row(threadId, 1, { role: "user", sendId: "earlier" });
    await (await page(threadId)).answer(answer({ ...chat, messages: [chat.messages[0]!, gone] }, 10));
    await (await nextList()).answer(latest(1));
    await send({ kind: "message", threadId, message: gone }, 11);
    expect(shown(id)).toEqual(texts(threadId, 1));
  });
}

it("keeps the branch chosen on the other PC when the old end's event arrives late", async () => {
  await open();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", 3), 10));
  await (await nextList()).answer(list(12, 3, { bots: [bot("a", 3, { activeLeafId: "t-a1" })] }));
  await send({ kind: "thread", threadId: "t-a", activeLeafId: "t-a2" }, 11);
  expect(shown("a")).toEqual(texts("t-a", 2));
});

it("does not bring back a chat that was deleted meanwhile", async () => {
  await open();
  await hello(10);
  const whole = await nextList();
  await (await page("t-a")).answer({ error: "no such conversation" }, 404);
  await whole.answer({ bots: [bot("b", 1)], groups: [group(1)], cursor: "s:10" });
  expect(store.state.bots.map(({ id }) => id)).toEqual(["b"]);
});

for (const chat of [bot("a", 1), group(1)]) {
  const { id, threadId } = chat;
  const gone = id === "a" ? { kind: "bot.deleted", botId: id } : { kind: "group.deleted", groupId: id };
  const back = id === "a" ? { kind: "bot", bot: chat } : { kind: "group", group: chat };

  it.each(["page first", "page last", "list first", "list last", "listed while gone"])("keeps the restored " + threadId + " (%s)", async order => {
    await open(id);
    await hello(10);
    const whole = await nextList(), mine = await page(threadId);
    if (order === "list first") await whole.answer(list(10));
    if (order === "page first") await mine.answer(answer(chat, 10));
    await send(gone, 11);
    await send(back, 12);
    if (order === "page last") await whole.answer(list(10));
    if (order !== "page first") await mine.answer(answer(chat, 12));
    if (order === "listed while gone") await whole.answer(list(11, 1, id === "a" ? { bots: [bot("b", 1)] } : { groups: [] }));
    if (order === "list last" || order === "page first") await whole.answer(list(10));
    expect(shown(id)).toEqual(texts(threadId, 1));
    if (order !== "list first" && order !== "page last") expect(store.state.selectedId).toBe(id);
  });

  it.each([false, true])("honors the last deletion of " + threadId + " (restored once = %s)", async restored => {
    await open(id);
    await hello(10);
    const whole = await nextList();
    await (await page(threadId)).answer(answer(chat, 10));
    if (restored) {
      await send(gone, 11);
      await send(back, 12);
    }
    await send(gone, 13);
    await whole.answer(list(10));
    expect(shown(id)).toBeUndefined();
  });
}

it("waits for the list when an older server's page has branches", async () => {
  await open();
  await hello(10);
  const whole = await nextList();
  await (await page("t-a")).answer({ messages: [...rows("t-a", 3), row("t-a", 3, { parentId: "t-a1" })], hasMore: false });
  expect(shown("a")).toEqual(texts("t-a", 1));
  await whole.answer(list(10, 3));
  expect(shown("a")).toEqual(texts("t-a", 3));
});

it("reads an older server's page without branches", async () => {
  await open();
  await hello(10);
  await (await page("t-a")).answer({ messages: rows("t-a", 3), hasMore: false });
  expect(shown("a")).toEqual(texts("t-a", 3));
});

it("types the words of a running reply that came before its page was read", async () => {
  await open();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", 3, { busy: true }), 13));
  const typed = { kind: "runtime", event: { type: "content.delta", threadId: "t-a", streamKind: "assistant_text", delta: "still " } };
  await send({ kind: "message", threadId: "t-a", message: row("t-a", 2) }, 11);
  await send(typed, 12);
  await send({ ...typed, event: { ...typed.event, delta: "writing" } }, 14);
  expect(shown("a")).toEqual(texts("t-a", 3));
  await vi.waitFor(() => expect(stream.streaming["t-a"]).toBe("still writing"));
});

it("types a running reply once when the stream opens again from an older first list", async () => {
  await open();
  const whole = await nextList();
  await hello(10);
  await (await page("t-a")).answer(answer(bot("a", 3, { busy: true }), 10));
  const typed = { kind: "runtime", event: { type: "content.delta", threadId: "t-a", streamKind: "assistant_text", delta: "typed once" } };
  await send(typed, 12);
  await whole.answer(list(5));
  await vi.waitFor(() => expect(Line.all.length).toBe(2));
  await hello(12, true);
  await send(typed, 12);
  await send({ ...typed, event: { ...typed.event, delta: ", then more" } }, 13);
  await send({ kind: "message", threadId: "t-b", message: row("t-b", 1) }, 14);
  expect([shown("a"), shown("b")]).toEqual([texts("t-a", 3), texts("t-b", 2)]);
  await vi.waitFor(() => expect(stream.streaming["t-a"]).toBe("typed once, then more"));
});
