// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { askUserStatus, canAnswerBotCard, chatNeedsYou, pinnedQuestion } from "@/lib/open-question";
import { StoreProvider, useStore, visibleMessages, type Bot, type Message } from "./store";

const threadId = "t-bot";
const lunch: Message = {
  id: "lunch", at: 1, parentId: null, role: "bot", kind: "options",
  card: { title: "Lunch", subtitle: "Book lunch?", options: ["Yes", "No"], askUser: true, staysOpen: true },
};
const dinner: Message = { ...lunch, id: "dinner", parentId: lunch.id, at: 2, card: { ...lunch.card!, subtitle: "Book dinner?" } };
const patch = (question: Message) => ({ ...question, card: { ...question.card!, answered: "Yes" } });
const reply = (id: string, parentId: string, at: number, question: Message): Message => ({
  id, parentId, at, role: "user", kind: "text", answersCard: question.id,
  text: question === lunch ? "Re: “Book lunch?”\nYes" : "Yes",
});

let unmount: () => Promise<void>;
afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(messages: Message[], winners: Record<string, Message>) {
  const bot: Bot = {
    id: "b1", threadId, name: "Bot", title: "", description: "", notifications: false,
    unread: false, color: "green", busy: false, messages, activeLeafId: messages.at(-1)!.id, hasMore: false,
    modelSelection: { instanceId: "inst", model: "m" },
  };
  let stream!: Stream;
  class Stream {
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    close() {}
    constructor() { stream = this; }
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/config") return Response.json({});
    if (String(url) === "/api/instances") return Response.json({ instances: [] });
    if (String(url) === "/api/routines") return Response.json({ routines: [], runs: [] });
    if (String(url) === "/api/bots?messages=200") {
      return Response.json({ bots: [bot], groups: [], queued: {}, computerControl: {} });
    }
    if (init?.method === "POST" && String(url).endsWith("/messages")) {
      const { cardId, answered } = JSON.parse(String(init.body));
      posts.push(cardId + " " + answered);
      return Response.json({
        error: "question already settled", message: patch(messages.find(m => m.id === cardId)!), answer: winners[cardId],
      }, { status: 409 });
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
    stream.onmessage!({ data: JSON.stringify({ threadId, ...data }), lastEventId: "" });
  });
  const pick = (question: Message) => act(async () => {
    store.dispatch({ type: "answerCard", botId: bot.id, messageId: question.id, answer: "No" });
  });
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await frame({ kind: "hello", resumed: false, cursor: "c1" });
  const chat = () => store.state.bots[0]!;
  const echo = async (question: Message) => {
    await frame({ kind: "message", message: winners[question.id] });
    await frame({ kind: "message.patch", message: patch(question) });
  };
  expect(pinnedQuestion(chat())?.id).toBe(dinner.id);
  return { frame, pick, chat, posts, echo };
}

function checkWinner(chat: Bot, question: Message, winner: Message) {
  expect(chat.messages.filter(m => m.id === winner.id)).toHaveLength(1);
  const card = chat.messages.find(m => m.id === question.id)!;
  expect(card.card?.answered).toBe("Yes");
  expect.soft(visibleMessages(chat).at(-1)?.id).toBe(winner.id);
  expect.soft(askUserStatus(chat.messages, card, chat.activeLeafId)).toEqual({ state: "answered", reply: "Yes" });
  expect.soft(pinnedQuestion(chat)?.id).toBeUndefined();
  expect.soft(chatNeedsYou(chat)).toBe(false);
  expect.soft(canAnswerBotCard(chat, card.id)).toBe(false);
}

it.each([true, false])("keeps a dinner winner on a restored version (409 before the switch frame %s)", async early => {
  const original = reply("original", dinner.id, 3, lunch);
  const edit = { ...original, id: "edit", at: 4, text: "No" };
  const winner = reply("dinner-yes", original.id, 5, dinner);
  const { frame, pick, chat, posts, echo } = await mount([patch(lunch), dinner, original, edit], { dinner: winner });
  if (early) await pick(dinner);
  await frame({ kind: "thread", activeLeafId: original.id, workerPermissions: [] });
  if (!early) await pick(dinner);
  expect(posts).toEqual(["dinner No"]);
  await echo(dinner);
  checkWinner(chat(), dinner, winner);
  await pick(dinner);
  expect(posts).toEqual(["dinner No"]);
});

it.each([true, false])("keeps two delivered winners on a linear chat (409s before progress %s)", async early => {
  const progress: Message = { id: "M", parentId: dinner.id, at: 3, role: "bot", kind: "text", text: "Checking availability" };
  const first = { ...reply("dinner-yes", progress.id, 4, dinner), queueId: "q1" };
  const second = { ...reply("lunch-yes", first.id, 5, lunch), queueId: "q2", steered: true };
  const { frame, pick, chat, posts, echo } = await mount([lunch, dinner], { dinner: first, lunch: second });
  if (!early) await frame({ kind: "message", message: progress });
  await pick(dinner);
  expect(pinnedQuestion(chat())?.id).toBe(lunch.id);
  await pick(lunch);
  expect(posts).toEqual(["dinner No", "lunch No"]);
  if (early) await frame({ kind: "message", message: progress });
  await echo(dinner);
  await echo(lunch);
  checkWinner(chat(), lunch, second);
  await pick(lunch);
  expect(posts).toEqual(["dinner No", "lunch No"]);
});
