// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { askUserStatus, canAnswerBotCard, chatNeedsYou, pinnedQuestion } from "@/lib/open-question";
import { StoreProvider, useStore, visibleMessages, type Bot, type Message } from "./store";

import { settledAsk } from "../../server/ask-user";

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

interface Stream { onmessage: ((event: { data: string; lastEventId: string }) => void) | null; close: () => void }
let unmount: () => Promise<void>;
afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(messages: Message[], receipt: NonNullable<ReturnType<typeof settledAsk>>) {
  const bot: Bot = {
    id: "b1", threadId, name: "Bot", title: "", description: "", notifications: false,
    unread: false, color: "green", busy: false, messages, activeLeafId: messages.at(-1)!.id, hasMore: false,
    modelSelection: { instanceId: "inst", model: "m" },
  };
  let stream!: Stream;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", function () { return (stream = { onmessage: null, close() {} }); });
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
        error: "question already settled", ...receipt,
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
  const frame = (data: { kind: string; message?: Message | NonNullable<typeof receipt.answer>; workerPermissions?: []; resumed?: boolean; cursor?: string }) => act(async () => {
    stream.onmessage!({ data: JSON.stringify({ threadId, ...data }), lastEventId: "" });
  });
  const pick = (question: Message) => act(async () => {
    store.dispatch({ type: "answerCard", botId: bot.id, messageId: question.id, answer: "No" });
  });
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await frame({ kind: "hello", resumed: false, cursor: "c1" });
  const chat = () => store.state.bots[0]!;
  const echo = async (question: Message) => {
    await frame({ kind: "message", message: receipt.answer });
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

// A fresh edit is broadcast as a branched message with permissions. Only a version
// selection sends a separate thread frame. An answer during the edit can be steered.
it.each([true, false])("keeps the winning answer on a new edit (409 ahead of edit %s)", async early => {
  const original = reply("original", dinner.id, 3, lunch);
  const edit = { ...original, id: "edit", at: 4, text: "No" };
  const winner = { ...reply("dinner-yes", edit.id, 5, dinner), steered: true };
  const updated = { ...edit, turnModel: { instanceId: "inst", model: "m" } };
  // The active path shares row identities with the server transcript.
  const rows: Parameters<typeof settledAsk>[0] = JSON.parse(JSON.stringify([patch(lunch), patch(dinner), original, updated, winner]));
  const receipt = settledAsk(rows, dinner.id, rows.filter(row => row.id !== original.id));
  expect(receipt?.answer?.id).toBe(winner.id);
  const { frame, pick, chat, posts, echo } = await mount([patch(lunch), dinner, original], receipt!);
  if (early) await pick(dinner);
  await frame({ kind: "message", message: edit, workerPermissions: [] });
  await frame({ kind: "message.patch", message: updated });
  if (!early) await pick(dinner);
  expect(posts).toEqual(["dinner No"]);
  await echo(dinner);
  checkWinner(chat(), dinner, winner);
  await pick(dinner);
  expect(posts).toEqual(["dinner No"]);
});
