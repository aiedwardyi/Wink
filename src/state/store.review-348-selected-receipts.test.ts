// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { askUserStatus, canAnswerBotCard, chatNeedsYou, pinnedQuestion } from "@/lib/open-question";
import { StoreProvider, useStore, visibleMessages, type Bot, type Message } from "./store";

const ask: Message = {
  id: "ask", at: 1, parentId: null, role: "bot", kind: "options",
  card: { title: "Lunch", subtitle: "Book lunch?", options: ["Yes", "No"], askUser: true, staysOpen: true },
};
const bot: Bot = {
  id: "b1", threadId: "t-bot", name: "Bot", title: "", description: "", notifications: false,
  unread: false, color: "green", busy: false, messages: [ask], activeLeafId: ask.id, hasMore: false,
  modelSelection: { instanceId: "inst", model: "m" },
};
const winningCard = { ...ask, card: { ...ask.card!, answered: "Yes" } };
const yes: Message = { id: "yes", at: 2, parentId: ask.id, role: "user", kind: "text", text: "Yes" };
const edit: Message = { ...yes, id: "edit", at: 3, text: "Decide later" };
const edited: Bot = { ...bot, messages: [ask, yes, edit], activeLeafId: edit.id };
let unmount: () => Promise<void>;

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(initial: Bot, receipt: () => Response | Promise<Response>) {
  let stream!: Stream;
  class Stream {
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    close() {}
    constructor() { stream = this; }
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  let current = initial;
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/config") return Response.json({});
    if (String(url) === "/api/instances") return Response.json({ instances: [] });
    if (String(url) === "/api/routines") return Response.json({ routines: [], runs: [] });
    if (String(url) === "/api/bots?messages=200") {
      return Response.json({ bots: [current], groups: [], queued: {}, computerControl: {} });
    }
    if (init?.method === "POST" && String(url).endsWith("/messages")) {
      posts.push(JSON.parse(String(init.body)).answered);
      return receipt();
    }
    return Response.json({}, { status: 404 });
  });
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  unmount = async () => { await act(async () => root.unmount()); };
  const frame = (data: object) => act(async () => {
    stream.onmessage!({ data: JSON.stringify(data), lastEventId: "" });
  });
  const pick = (messageId = ask.id) => act(async () => {
    store.dispatch({ type: "answerCard", botId: bot.id, messageId, answer: "No" });
  });
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await frame({ kind: "hello", resumed: false, cursor: "c1" });
  const chat = () => store.state.bots[0]!;
  expect(pinnedQuestion(chat())?.id).toBe(ask.id);
  const reconnect = async (snapshot: Bot) => {
    const before = store.state.snapshots;
    current = snapshot;
    await frame({ kind: "hello", resumed: false, cursor: "c2" });
    expect(store.state.snapshots).toBe(before + 1);
  };
  return { frame, pick, chat, posts, reconnect };
}

it("keeps the other screen's winning tap when the 409 arrives before its echo", async () => {
  const answer = { ...yes, answersCard: ask.id };
  const { frame, pick, chat, posts } = await mount(bot, () => Response.json({
    error: "question already settled", message: winningCard, answer,
  }, { status: 409 }));
  await pick();
  expect(posts).toEqual(["No"]);
  await frame({ kind: "message", threadId: bot.threadId, message: answer });
  await frame({ kind: "message.patch", threadId: bot.threadId, message: winningCard });
  const live = chat();
  expect(live.messages.map(row => row.id)).toEqual([ask.id, answer.id]);
  expect(live.messages[0]?.card?.answered).toBe("Yes");
  expect.soft(askUserStatus(live.messages, live.messages[0]!, live.activeLeafId)).toEqual({ state: "answered", reply: "Yes" });
  expect.soft(pinnedQuestion(live)?.id).toBeUndefined();
  await pick();
  expect(posts).toEqual(["No"]);
});

it.fails.each([202, 409])("releases a cancelled queue on a fully loaded edit after a remote task return (%i)", async status => {
  const queueId = "cancelled-on-desktop";
  const { frame, pick, chat, posts, reconnect } = await mount(edited, () => Response.json(
    status === 202 ? { ok: true, threadId: bot.threadId, queued: true, queueId }
      : { queueId, error: "question already settled", message: winningCard }, { status }));
  await pick();
  expect(posts).toEqual(["No"]);
  await reconnect({ ...bot, threadId: "other", messages: [], activeLeafId: null });
  expect(chat().threadId).toBe("other");
  const { messages: _messages, ...record } = edited;
  await frame({ kind: "bot", bot: record });
  await frame({ kind: "bot", bot: edited });
  expect(chat().messages.map(row => row.id)).toEqual([ask.id, yes.id, edit.id]);
  expect(chat().activeLeafId).toBe(edit.id);
  expect(pinnedQuestion(chat())?.id).toBe(ask.id);
  expect(canAnswerBotCard(chat(), ask.id)).toBe(true);
  await pick();
  expect(posts).toEqual(["No", "No"]);
});

const answer = { ...yes, answersCard: ask.id };
const conflict = (row = answer, message?: Message) =>
  Response.json({ error: "question already settled", message, answer: row }, { status: 409 });

function expectWinner(live: Bot) {
  expect(live.activeLeafId).toBe(answer.id);
  expect(live.messages.map(row => row.id)).toEqual([ask.id, answer.id]);
  expect(askUserStatus(live.messages, live.messages[0]!, live.activeLeafId)).toEqual({ state: "answered", reply: "Yes" });
  expect(pinnedQuestion(live)).toBeNull();
  expect(chatNeedsYou(live)).toBe(false);
  expect(canAnswerBotCard(live, ask.id)).toBe(false);
}

it.each([winningCard, ask, undefined])("follows the sole answer immediately on a 409 with card %j", async message => {
  const { pick, chat, posts } = await mount(bot, () => conflict(answer, message));
  await pick();
  expectWinner(chat());
  await pick();
  expect(posts).toEqual(["No"]);
});

it.each(["row and patch", "row only", "row and edit"])("handles the stream before the 409 (%s)", async order => {
  let finish!: (response: Response) => void;
  const { frame, pick, chat, posts } = await mount(bot, () => new Promise<Response>(resolve => { finish = resolve; }));
  await pick();
  await frame({ kind: "message", threadId: bot.threadId, message: answer });
  if (order === "row and patch") {
    await frame({ kind: "message.patch", threadId: bot.threadId, message: winningCard });
    expectWinner(chat());
  }
  if (order === "row and edit") await frame({ kind: "message", threadId: bot.threadId, message: { ...edit, answersCard: ask.id, text: "No" } });
  await act(async () => finish(conflict(answer, winningCard)));
  const live = chat();
  if (order === "row and edit") {
    expect(live.activeLeafId).toBe(edit.id);
    expect(askUserStatus(live.messages, live.messages[0]!, live.activeLeafId)).toEqual({ state: "answered", reply: "No" });
    await frame({ kind: "thread", threadId: bot.threadId, activeLeafId: answer.id });
    expect(askUserStatus(chat().messages, chat().messages[0]!, chat().activeLeafId)).toEqual({ state: "answered", reply: "Yes" });
  } else expectWinner(live);
  await pick();
  expect(posts).toEqual(["No"]);
});

it("settles from the live row alone before a local tap", async () => {
  const { frame, pick, chat, posts } = await mount(bot, () => conflict(answer, winningCard));
  await frame({ kind: "message", threadId: bot.threadId, message: answer });
  expectWinner(chat());
  await pick();
  expect(posts).toEqual([]);
});

it("keeps the other question tappable when lunch gets a 409", async () => {
  const dinner = { ...ask, id: "dinner", card: { ...ask.card!, subtitle: "Book dinner?" } };
  const lunch = { ...ask, parentId: dinner.id, at: 2 };
  const initial = { ...bot, messages: [dinner, lunch] };
  const receipt = vi.fn(() => Response.json({ ok: true }, { status: 202 }))
    .mockImplementationOnce(() => conflict({ ...answer, at: 3 }, { ...winningCard, parentId: dinner.id, at: 2 }));
  const { pick, chat, posts } = await mount(initial, receipt);
  await pick();
  expect(pinnedQuestion(chat())?.id).toBe(dinner.id);
  expect(canAnswerBotCard(chat(), dinner.id)).toBe(true);
  await pick();
  expect(posts).toEqual(["No"]);
  await pick(dinner.id);
  expect(posts).toEqual(["No", "No"]);
});

const progress: Message = { id: "M", parentId: ask.id, at: 2, role: "bot", kind: "text", text: "Checking availability" };
const winner = { ...answer, parentId: progress.id, at: 3 };

it("follows the receipt on a version switch only until the live answer arrives", async () => {
  const side = { ...progress, id: "side" };
  const initial = { ...bot, messages: [ask, progress, side], activeLeafId: side.id };
  const { frame, pick, chat } = await mount(initial, () => conflict(winner, winningCard));
  const select = { kind: "thread", threadId: bot.threadId, activeLeafId: progress.id };
  await pick();
  expect(chat().activeLeafId).toBe(side.id);
  await frame(select);
  expect(chat().activeLeafId).toBe(winner.id);
  await frame({ kind: "message", threadId: bot.threadId, message: winner });
  await frame(select);
  expect(chat().activeLeafId).toBe(progress.id);
});

it.each(["with", "without"])("keeps Yes when the 409 %s a patch beats the answer's parent", async patch => {
  const { frame, pick, chat, posts } = await mount(bot, () => conflict(winner, patch === "with" ? winningCard : undefined));
  await pick();
  await pick();
  expect(posts).toEqual(["No"]);
  await frame({ kind: "message", threadId: bot.threadId, message: progress });
  expect.soft(canAnswerBotCard(chat(), ask.id)).toBe(false);
  await frame({ kind: "message", threadId: bot.threadId, message: winner });
  const live = chat();
  expect(live.messages).toHaveLength(3);
  expect.soft(visibleMessages(live).map(row => row.id)).toEqual([ask.id, progress.id, winner.id]);
  expect.soft(askUserStatus(live.messages, live.messages[0]!, live.activeLeafId)).toEqual({ state: "answered", reply: "Yes" });
  expect.soft(pinnedQuestion(live)).toBeNull();
  expect.soft(chatNeedsYou(live)).toBe(false);
  expect.soft(canAnswerBotCard(live, ask.id)).toBe(false);
  await pick();
  expect(posts).toEqual(["No"]);
});

it("keeps a selected side branch when the answer's missing parent arrives", async () => {
  const root = { ...progress, id: "root", parentId: null, at: 0 };
  const side = { ...progress, id: "side", parentId: root.id, at: 1 };
  const initial = { ...bot, messages: [root, { ...ask, parentId: root.id }, side], activeLeafId: side.id };
  const { frame, pick, chat, posts } = await mount(initial, () => conflict(winner, { ...winningCard, parentId: root.id }));
  await pick();
  for (const message of [progress, winner]) {
    await frame({ kind: "message", threadId: bot.threadId, message });
    expect(chat().activeLeafId).toBe(side.id);
  }
  expect(pinnedQuestion(chat())).toBeNull();
  await pick();
  expect(posts).toEqual(["No"]);
});
