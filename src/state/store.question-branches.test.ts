// @vitest-environment happy-dom
import { act, createElement, startTransition, type ReactNode } from "react";
import { AskUserRecord } from "@/components/AskUserRecord";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { pinnedQuestion } from "@/lib/open-question";
import { StoreProvider, useStore, visibleMessages, type Bot, type Group, type Message } from "./store";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "b1",
  threadId: "t-bot",
  name: "Bot",
  title: "",
  description: "",
  notifications: false,
  unread: false,
  color: "green",
  busy: true,
  activity: "working",
  messages: [],
  modelSelection: { instanceId: "inst", model: "m" },
};
const group: Group = {
  id: "g1",
  threadId: "t-group",
  name: "Room",
  memberIds: ["b1"],
  busyBotId: "b1",
  defaultResponder: { kind: "everyone" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  messages: [],
};

let store: ReturnType<typeof useStore>;
let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(
  threadPage: (threadId: string, init?: RequestInit) => Response | Promise<Response>,
  post: (init?: RequestInit) => Promise<Response> = async () => {
    throw new TypeError("Load failed");
  },
  bots: Bot[] = [bot],
  groups: Group[] = [group],
  cardPatch?: () => Promise<Response>,
  screen?: (current: Bot) => ReactNode,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots, groups, computerControl: {} });
    if (init?.method === "PATCH" && path.includes("/cards/") && cardPatch) return cardPatch();
    if (init?.method === "POST" && (path.endsWith("/messages") || path.endsWith("/respond") || path.endsWith("/reactions"))) return post(init);
    const page = path.match(/^\/api\/threads\/([\w-]+)\/messages\?/);
    if (page) return threadPage(page[1]!, init);
    return Response.json({ error: "not in this test" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function Probe() {
    store = useStore();
    return store.state.bots[0] && screen ? screen(store.state.bots[0]) : null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
  return fetch;
}

const question = (id: string, at: number, parentId: string | null = null): Message => ({
  id, at, parentId, role: "bot", kind: "options",
  card: { title: "Question", subtitle: id, options: ["Yes", "No"], askUser: true, staysOpen: true },
});
const page = () => Response.json({ messages: [], hasMore: false });
const ok = async (_init?: RequestInit) => Response.json({ ok: true, threadId: bot.threadId }, { status: 202 });
const answerFrom = (botId: string, messageId: string, answer: string, threadId: string, messages: Message[]) => {
  const action = { type: "answerCard" as const, botId, messageId, answer, view: { threadId, messages } };
  store.dispatch(action);
};
const pick = (ask: Message, threadId = bot.threadId) => act(async () => answerFrom(bot.id, ask.id, "No", threadId, [ask]));

it.each([true, false])("restores the last saved reaction after a refused tap (was on %s)", async on => {
  const message = { ...question("lunch", 1), reactions: on ? [{ emoji: "👍", by: "user" }] : undefined };
  const post = vi.fn(async (_init?: RequestInit) => Response.json({ error: "refused" }, { status: 409 }));
  await mount(page, post, [{ ...bot, messages: [message] }]);
  await act(async () => store.dispatch({ type: "toggleReaction", threadId: bot.threadId, messageId: message.id, emoji: "👍", message }));
  expect(store.state.bots[0]!.messages[0]!.reactions).toEqual(message.reactions);
  expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ on: !on });
});

it.each([200, 409])("keeps a newer reaction from the other PC after a late %i", async status => {
  const message = question("lunch", 1);
  const like = { emoji: "👍", by: "user" };
  const saved = { ...message, reactions: [like] };
  let settle!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { settle = resolve; });
  await mount(page, () => pending, [{ ...bot, messages: [message] }]);
  await act(async () => store.dispatch({ type: "toggleReaction", threadId: bot.threadId, messageId: message.id, emoji: like.emoji, message }));
  const frame = (row: Message) => act(async () => FakeEventSource.last!.onmessage!({
    data: JSON.stringify({ kind: "message.patch", threadId: bot.threadId, message: row }), lastEventId: "",
  }));
  await frame(saved);
  if (status === 200) await frame(message);
  await act(async () => settle(Response.json(status === 200 ? { message: saved } : { error: "refused" }, { status })));
  expect(store.state.bots[0]!.messages[0]!.reactions).toEqual(status === 200 ? undefined : [like]);
});

it("uses the mark on screen for the next tap while the previous reply is in flight", async () => {
  const message = question("lunch", 1);
  const like = { emoji: "👍", by: "user" };
  let settle!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { settle = resolve; });
  const post = vi.fn(async (_init?: RequestInit) => pending);
  await mount(page, post, [{ ...bot, messages: [message] }]);
  const tap = () => store.dispatch({ type: "toggleReaction", threadId: bot.threadId, messageId: message.id, emoji: like.emoji, message });
  await act(async () => tap());
  for (const row of [{ ...message, reactions: [like] }, message]) {
    await act(async () => FakeEventSource.last!.onmessage!({
      data: JSON.stringify({ kind: "message.patch", threadId: bot.threadId, message: row }), lastEventId: "",
    }));
  }
  await act(async () => tap());
  await act(async () => settle(Response.json({ ok: true })));
  expect(post.mock.calls.map(([init]) => JSON.parse(String(init?.body)).on)).toEqual([true, true]);
  expect(store.state.bots[0]!.messages[0]!.reactions).toEqual([like]);
});

it("keeps both taps in order when only the first one saved", async () => {
  const message = question("lunch", 1);
  const post = vi.fn(ok).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}, { status: 409 }));
  await mount(page, post, [{ ...bot, messages: [message] }]);
  const tap = () => store.dispatch({ type: "toggleReaction", threadId: bot.threadId, messageId: message.id, emoji: "👍", message });
  await act(async () => { tap(); tap(); });
  expect(post.mock.calls.map(([init]) => JSON.parse(String(init?.body)).on)).toEqual([true, false]);
  expect(store.state.bots[0]!.messages[0]!.reactions).toEqual([{ emoji: "👍", by: "user" }]);
});

it("posts once on restored dinner after delivering a local tap on the edit", async () => {
  const lunch = question("lunch", 1);
  const dinner = question("dinner", 2, lunch.id);
  const original: Message = { role: "user", kind: "text", id: "yes", at: 3, parentId: dinner.id, answersCard: lunch.id, text: "Yes" };
  const edit = { ...original, id: "edit", at: 4, text: "No" };
  const post = vi.fn(ok);
  await mount(page, post, [{ ...bot, messages: [lunch, dinner, original, edit], activeLeafId: edit.id }], []);
  await pick(dinner);
  expect(post).toHaveBeenCalledOnce();
  const { sendId } = JSON.parse(String(post.mock.calls[0]![0]?.body));
  const delivery = { ...edit, id: "no", at: 5, parentId: edit.id, answersCard: dinner.id, sendId };
  await act(async () => store.dispatch({ type: "messageAdded", threadId: bot.threadId, message: delivery }));
  await act(async () => store.dispatch({ type: "threadActive", threadId: bot.threadId, activeLeafId: original.id }));
  expect(pinnedQuestion(store.state.bots[0]!)?.id).toBe(dinner.id);
  post.mockClear();
  await act(async () => {
    for (const answer of ["Yes", "No"]) store.dispatch({ type: "answerCard", botId: bot.id, messageId: dinner.id, answer });
  });
  await pick(dinner);
  expect(post).toHaveBeenCalledOnce();
  expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ cardId: dinner.id, answered: "Yes" });
});

it("does not send a stale question as ordinary text to a different task", async () => {
  const post = vi.fn(ok);
  const ask = question("previous", 1);
  const patch = vi.fn(async () => Response.json({ error: "no such card" }, { status: 404 }));
  // Keep the previous screen mounted while a task switch is rendering.
  const hold = new Promise<void>(() => {});
  await mount(page, post, [{ ...bot, threadId: "previous-task", messages: [ask, question("later", 2, ask.id)] }], [], patch, (current) => {
    if (current.threadId === bot.threadId) throw hold;
    return createElement(AskUserRecord, {
      message: ask, transcript: current.messages, askerName: current.name,
      onPick: (answer) => answerFrom(current.id, ask.id, answer, current.threadId, current.messages),
    });
  });
  await act(async () => startTransition(() => store.dispatch({ type: "botPatched", bot })));
  const choice = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === "No");
  expect(choice).toBeDefined();
  await act(async () => choice!.click());
  const sent = post.mock.calls.map(([init]) => JSON.parse(String(init?.body))).map(({ text, threadId, cardId }) => ({ text, threadId, cardId }));
  expect(sent).toEqual([]);
});

it("can answer the pin when an older routine card arrived after the local typed reply", async () => {
  const post = vi.fn(ok);
  const seen = question("save changes?", 1);
  const routine: Message = { role: "bot", kind: "routine.run", id: "run", at: 2, parentId: seen.id };
  const unseen = question("cancel job?", 3, routine.id);
  const yes: Message = { role: "user", kind: "text", text: "Yes", id: "answer", at: 4, parentId: unseen.id };
  await mount(page, post, [{ ...bot, messages: [seen, yes, routine, unseen], activeLeafId: yes.id }], []);
  const live = store.state.bots[0]!;
  expect(pinnedQuestion(live, visibleMessages(live))?.id).toBe(unseen.id);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: unseen.id, answer: "No" }));
  expect(post).toHaveBeenCalledOnce();
});

it("does not switch to a newer side branch on a 409 from a missed answer", async () => {
  const root: Message = { role: "user", kind: "text", text: "start", id: "root", at: 0, parentId: null };
  const ask = question("question", 1, root.id);
  const active: Message = { role: "bot", kind: "text", text: "working", id: "chosen", at: 2, parentId: root.id };
  const answer: Message = { role: "user", kind: "text", text: "Yes", answersCard: ask.id, id: "elsewhere", at: 3, parentId: ask.id };
  const post = vi.fn(async () => Response.json({
    error: "question already settled", message: { ...ask, card: { ...ask.card!, answered: "Yes" } }, answer,
  }, { status: 409 }));
  await mount(page, post, [{ ...bot, messages: [root, ask, active], activeLeafId: active.id }], []);
  await pick(ask);
  expect(store.state.bots[0]!.messages[1]?.card?.answered).toBe("Yes");
  expect(store.state.bots[0]!.activeLeafId).toBe(active.id);
});

it("reopens a live provider question after the request failed offline", async () => {
  const live: Message = { id: "q1", role: "bot", kind: "options", at: 1, card: { requestId: "req", title: "Question", subtitle: "Next?", options: ["Yes", "No"] } };
  await mount(page, undefined, [{ ...bot, messages: [live] }], []);
  await pick(live);
  await vi.waitFor(() => expect(store.state.error).not.toBeNull());
  expect(store.state.bots[0]!.messages[0]?.card?.answered).toBeUndefined();
});

it("does not leave a failed detached choice picked when the person switches away and back", async () => {
  const ask = question("earlier", 1);
  const home = { ...bot, messages: [], hasMore: true };
  let refuse!: (res: Response) => void;
  const post = () => new Promise<Response>((resolve) => { refuse = resolve; });
  await mount(page, post, [home], []);
  await pick(ask);
  const to = async (threadId: string) => act(async () => {
    store.dispatch({ type: "botPatched", bot: { ...home, threadId } });
  });
  await to("other-task");
  await act(async () => refuse(Response.json({ error: "send failed" }, { status: 500 })));
  await to(bot.threadId);
  expect(store.state.olderPatches[bot.threadId]?.[ask.id]?.card?.answered).toBeUndefined();
});

it("allows another group choice after the POST and recovery lookup both fail offline", async () => {
  const ask: Message = { ...question("ask", 1), from: { botId: bot.id, name: bot.name, color: "green" } };
  const offline = async (): Promise<Response> => { throw new TypeError("offline"); };
  const post = vi.fn(offline);
  await mount(offline, post, [bot], [{ ...group, messages: [ask] }]);
  for (const answer of ["Yes", "No"]) {
    await act(async () => store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer }));
    await vi.waitFor(() => expect(store.state.acceptedSends[group.threadId]).toBeUndefined());
  }
  expect(post).toHaveBeenCalledTimes(2);
});
