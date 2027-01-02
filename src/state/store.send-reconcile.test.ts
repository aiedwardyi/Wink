// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { withAcceptedMessages } from "@/lib/send-accept";
import { askUserStatus } from "@/lib/open-question";
import { reloadHeld } from "@/lib/reload-hold";
import { composeMessage } from "@/lib/composer-attachments";
import { botDraftId, draftPicks, endEdit, getDraftAttachments, rememberQueuedDraft, replyDraft, setDraft, startEdit, storedDraft, takeQueuedDraft, typeEdit } from "@/lib/drafts";
import { ConnectionError } from "@/lib/error-text";
import { api, StoreProvider, useStore, type Bot, type Group, type Message, type OptionCardData } from "./store";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = {
  id: "b1",
  threadId: "t-bot",
  name: "Bot",
  busy: true,
  activity: "working",
  messages: [],
  modelSelection: { instanceId: "inst", model: "m" },
} as unknown as Bot;
const group = {
  id: "g1",
  threadId: "t-group",
  name: "Room",
  memberIds: ["b1"],
  busyBotId: "b1",
  messages: [],
} as unknown as Group;
const accepted = (threadId: string): Message => ({
  id: `m-${threadId}`,
  at: 1,
  role: "user",
  kind: "text",
  text: "hello",
  sendId: "s1",
});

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
  snapshot: object = {},
  cardPatch?: () => Promise<Response>,
  routines?: () => Promise<Response>,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots, groups, computerControl: {}, ...snapshot });
    if (path === "/api/routines" && routines) return routines();
    if (init?.method === "PATCH" && path.includes("/cards/") && cardPatch) return cardPatch();
    if (init?.method === "POST" && (path.endsWith("/messages") || path.endsWith("/respond"))) return post(init);
    const page = path.match(/^\/api\/threads\/([\w-]+)\/messages\?/);
    if (page) return threadPage(page[1]!, init);
    return Response.json({ error: "not in this test" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function Probe() {
    store = useStore();
    return null;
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
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
  return fetch;
}

const sends = [
  { name: "send", threadId: bot.threadId, action: (onError: () => void) => ({ type: "send", botId: bot.id, text: "hello", sendId: "s1", threadId: bot.threadId, onError }) },
  { name: "sendGroup", threadId: group.threadId, action: (onError: () => void) => ({ type: "sendGroup", groupId: group.id, text: "hello", sendId: "s1", threadId: group.threadId, onError }) },
] as const;

const messagesOf = (threadId: string) =>
  store.state.bots.find((b) => b.threadId === threadId)?.messages ??
  store.state.groups.find((g) => g.threadId === threadId)?.messages;

const liveFrame = (data: string) =>
  FakeEventSource.last!.onmessage!({ data, lastEventId: "e2" });

it("requests the selected chat even when it has no rows yet", async () => {
  const fetch = await mount(() => Response.json({ messages: [] }));
  await act(async () => store.dispatch({ type: "select", id: group.id }));
  await act(async () => store.dispatch({ type: "select", id: group.id }));
  await act(async () => store.dispatch({ type: "select", id: bot.id }));
  const pages = fetch.mock.calls.map(([url]) => url).filter(path => path.startsWith("/api/threads/"));
  const room = `/api/threads/${group.threadId}/messages?limit=0`;
  expect(pages).toEqual([room, room, `/api/threads/${bot.threadId}/messages?limit=0`]);
});

it("takes the completed page in place when a chat already has last week's lines", async () => {
  const saved = accepted("saved"), last = accepted("last");
  await mount(() => Response.json({ messages: [] }), undefined, [{ ...bot, messages: [saved] }]);
  const another = { ...bot, id: "other", threadId: "different" };
  await act(async () => liveFrame(JSON.stringify({ kind: "bot", bot: another })));
  const order = store.state.bots.map(b => b.id);
  await act(async () => liveFrame(JSON.stringify({ kind: "bot", history: true, bot: { ...bot, messages: [last], activeLeafId: last.id, hasMore: true } })));
  expect(store.state.bots.map(b => b.id)).toEqual(order);
  expect(messagesOf(bot.threadId)).toEqual([last]);
});

it("applies live chat and routine frames while the first routines request is pending", async () => {
  let release!: (response: Response) => void;
  const routines = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
  await mount(() => Response.json({ messages: [] }), undefined, [bot], [], { cursor: "s:1" }, undefined, routines);
  const message: Message = { id: "reply", at: 1, role: "bot", kind: "text", text: "Here" };
  const routine = { id: "r1", name: "Current" };
  try {
    expect(routines).toHaveBeenCalledOnce();
    await act(async () => {
      liveFrame(JSON.stringify({ kind: "message", threadId: bot.threadId, message }));
      liveFrame(JSON.stringify({ kind: "routine", routine }));
    });
    expect(messagesOf(bot.threadId)).toEqual([message]);
    expect(store.state.routines).toEqual([routine]);
  } finally {
    await act(async () => release(Response.json({ routines: [{ ...routine, name: "Stale" }] })));
  }
  expect(store.state.routines).toEqual([routine]);
});

it("sends a tap's choice with its message and saves no card on its own", async () => {
  const ask = { id: "ask", at: 1, role: "bot", kind: "options", card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap"], askUser: true } } as Message;
  const post = vi.fn(async (_init?: RequestInit) => Response.json({ ok: true, threadId: bot.threadId }));
  const cardPatch = vi.fn(async () => Response.json({}));
  await mount(() => Response.json({ messages: [], hasMore: false }), post, [{ ...bot, messages: [ask] }], [], {}, cardPatch);
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "Yes, swap" }));
  await vi.waitFor(() => expect(post).toHaveBeenCalled());
  expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ text: "Yes, swap", actedAt: 1_000, cardId: ask.id, answered: "Yes, swap" });
  expect(cardPatch).not.toHaveBeenCalled();
});

it("leaves a question open when its tapped answer never reaches the server", async () => {
  const ask: Message = { id: "ask", at: 1, role: "bot", kind: "options", card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap", "No"], askUser: true, staysOpen: true } };
  const cardPatch = vi.fn(async () => Response.json({}));
  await mount(() => Response.json({ messages: [], hasMore: false }), undefined, [{ ...bot, messages: [ask] }], [], {}, cardPatch);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "Yes, swap" }));
  await vi.waitFor(() => expect(store.state.error).not.toBeNull());
  expect(cardPatch).not.toHaveBeenCalled();
  expect(store.state.bots[0]?.messages[0]?.card?.answered).toBeUndefined();
});

it.each([
  { name: "a 409 that carries no question row", response: () => Response.json({ error: "the bot switched tasks before it could receive the message" }, { status: 409 }), error: "Not sent. The chat moved to another task. Send your message again." },
  { name: "a cancelled receipt", response: () => Response.json({ ok: true, cancelled: true, threadId: bot.threadId }, { status: 202 }), error: null },
])("reopens a question when its tapped answer comes back as $name", async ({ response, error }) => {
  const ask: Message = { id: "ask", at: 1, role: "bot", kind: "options", card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap", "No"], askUser: true, staysOpen: true } };
  const post = vi.fn(async (_init?: RequestInit) => response());
  await mount(() => Response.json({ messages: [], hasMore: false }), post, [{ ...bot, messages: [ask] }], []);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "Yes, swap" }));
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(store.state.bots[0]?.messages[0]?.card?.answered).toBeUndefined());
  expect(store.state.error).toBe(error);
});

it.each(["dismissal", "linked answer", "missed patch"])("settles a stale room choice after a %s without a second send", async (cause) => {
  const ask: Message = { id: "ask", at: 1, role: "bot", kind: "options", from: { botId: bot.id, name: bot.name, color: "green" },
    card: { title: "Q", subtitle: "Swap?", options: ["Yes", "No"], askUser: true, staysOpen: true } };
  const closed = { ...ask, card: { ...ask.card!, dismissed: true } };
  const answer = { ...accepted(group.threadId), text: "No", answersCard: ask.id };
  const settlement = cause === "linked answer" ? { message: ask, answer } : cause === "dismissal" ? { message: closed } : {};
  const post = vi.fn(async () => Response.json({ error: "question already settled", ...settlement }, { status: 409 }));
  await mount(() => Response.json({ messages: cause === "missed patch" ? [closed] : [] }), post, [bot], [{ ...group, messages: [ask] }]);
  const tap = () => act(async () => store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer: "Yes" }));
  await tap();
  const messages = store.state.groups[0]!.messages;
  expect(askUserStatus(messages, ask)).toEqual(cause === "linked answer" ? { state: "answered", reply: "No" } : { state: "dismissed" });
  if (cause === "linked answer") expect(messages).toContainEqual(answer);
  await tap();
  expect(post).toHaveBeenCalledOnce();
  expect(store.state.acceptedSends[group.threadId]).toBeUndefined();
});

it.each(["send", "sendGroup"] as const)("keeps a %s visible below the lines that arrive during catch-up", async type => {
  const old = { id: "old", at: 1, role: "bot", kind: "text", text: "Yesterday" } as Message;
  let finish!: (response: Response) => void;
  const post = vi.fn((_init?: RequestInit) => new Promise<Response>(done => { finish = done; }));
  await mount(() => Response.json({}), post, [{ ...bot, busy: false, messages: [old], activeLeafId: old.id }], [{ ...group, busyBotId: undefined, messages: [old] }]);
  const send = { text: "While waiting", catchingUp: true };
  await act(async () => store.dispatch(type === "send" ? { type, botId: bot.id, ...send } : { type, groupId: group.id, ...send }));
  const threadId = type === "send" ? bot.threadId : group.threadId;
  expect(store.state.acceptedSends[threadId]?.[0]?.text).toBe(send.text);
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  const body = JSON.parse(String(post.mock.calls[0]![0]?.body));
  await act(async () => finish(Response.json({ ok: true, threadId, message: { ...accepted(threadId), sendId: body.sendId, text: send.text } })));
  expect(body).not.toHaveProperty("sentAfterId");
});

it("keeps a group reply being written above the line sent under it during catch-up", async () => {
  const asked = { id: "q1", at: 1, role: "user", kind: "text", text: "Order six apricots" } as Message;
  const post = vi.fn(async (_init?: RequestInit) => Response.json({ ok: true, threadId: group.threadId }));
  await mount(() => Response.json({}), post, [bot], [{ ...group, messages: [asked] }]);
  const event = { threadId: group.threadId, turnId: "turn-1", createdAt: new Date().toISOString() };
  await act(async () => {
    liveFrame(JSON.stringify({ kind: "runtime", event: { ...event, type: "turn.started" } }));
    liveFrame(JSON.stringify({ kind: "runtime", event: { ...event, type: "content.delta", streamKind: "assistant_text", delta: "Six apricots are on their" } }));
  });
  await act(async () => store.dispatch({ type: "sendGroup", groupId: group.id, text: "And a cake", catchingUp: true }));
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(JSON.parse(String(post.mock.calls[0]![0]?.body)).sentAfterId).toBe("stream:turn-1:q1");
});

it("leaves a group card open when the single choice send is refused", async () => {
  const ask = { id: "ask", at: 1, role: "bot", kind: "options", from: { botId: bot.id, name: "Bot", color: "green" }, card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap"], askUser: true } } as Message;
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const cardPatch = vi.fn(async () => Response.json({}));
  const post = vi.fn(async (_init?: RequestInit) => pending);
  const peer: Message = { id: "peer", at: 1_300, role: "bot", kind: "text", text: "already here" };
  await mount(() => Response.json({ messages: [], hasMore: false }), post, [bot], [{ ...group, messages: [ask, peer] }], {}, cardPatch);
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  await act(async () => store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer: "Yes, swap" }));
  await vi.waitFor(() => expect(post).toHaveBeenCalled());
  await act(async () => release(Response.json({ error: "the channel switched tasks before it could receive the message" }, { status: 409 })));
  await vi.waitFor(() => expect(store.state.acceptedSends[group.threadId]).toBeUndefined());
  expect(cardPatch).not.toHaveBeenCalled();
  expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ actedAt: 1_301, cardId: ask.id, answered: "Yes, swap", sentAfterId: peer.id });
  expect(store.state.groups[0]?.messages[0]?.card?.answered).toBeUndefined();
});

it("sends one POST on a double tap or two quick choices on a bot card, and reopens on refusal", async () => {
  const ask: Message = { id: "ask", at: 1, role: "bot", kind: "options", card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap", "No"], askUser: true, staysOpen: true } };
  const pending: Array<(response: Response) => void> = [];
  const post = vi.fn((_init?: RequestInit) => new Promise<Response>((resolve) => { pending.push(resolve); }));
  await mount(() => Response.json({ messages: [], hasMore: false }), post, [{ ...bot, messages: [ask] }], []);
  try {
    await act(async () => {
      store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "Yes, swap" });
      store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "No" });
    });
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ cardId: ask.id, answered: "Yes, swap", text: "Yes, swap" });
    expect(store.state.bots[0]?.messages[0]?.card?.answered).toBe("Yes, swap");
    await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "No" }));
    expect(post).toHaveBeenCalledOnce();
    await act(async () => pending.shift()!(Response.json({ error: "server failed" }, { status: 500 })));
    await vi.waitFor(() => expect(store.state.bots[0]?.messages[0]?.card?.answered).toBeUndefined());
    await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "No" }));
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(post.mock.calls[1]![0]?.body))).toMatchObject({ cardId: ask.id, answered: "No", text: "No" });
    await act(async () => pending.shift()!(Response.json({ ok: true, threadId: bot.threadId }, { status: 202 })));
    await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "Yes, swap" }));
    expect(post).toHaveBeenCalledTimes(2);
    expect(store.state.bots[0]?.messages[0]?.card?.answered).toBe("No");
  } finally {
    await act(async () => { while (pending.length) pending.shift()!(Response.json({ ok: true, threadId: bot.threadId }, { status: 202 })); });
  }
});

it("ignores a repeat tap on an off-path bot card", async () => {
  const root: Message = { id: "root", at: 1, role: "user", kind: "text", text: "hi" };
  const ask: Message = { id: "ask", at: 2, parentId: "root", role: "bot", kind: "options", card: { title: "Q", subtitle: "Swap?", options: ["Yes, swap", "No"], askUser: true, staysOpen: true } };
  const active: Message = { id: "active", at: 3, parentId: "root", role: "bot", kind: "text", text: "other branch" };
  const post = vi.fn(async () => Response.json({ ok: true, threadId: bot.threadId }, { status: 202 }));
  await mount(() => Response.json({ messages: [], hasMore: false }), post, [{ ...bot, messages: [root, ask, active], activeLeafId: "active" }], []);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "Yes, swap" }));
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "No" }));
  expect(post).toHaveBeenCalledOnce();
  expect(store.state.bots[0]?.messages.find((m) => m.id === ask.id)?.card?.answered).toBe("Yes, swap");
});

it("sends one answer on a double tap or two quick choices on a group card, and reopens on refusal", async () => {
  const ask: Message = { id: "ask", at: 1, role: "bot", kind: "options", from: { botId: bot.id, name: "Bot", color: "green" }, card: { title: "Q", subtitle: "Swap?", options: ["Yes", "No"], askUser: true, staysOpen: true } };
  const pending: Array<(response: Response) => void> = [];
  const post = vi.fn((_init?: RequestInit) => new Promise<Response>((resolve) => { pending.push(resolve); }));
  await mount(() => Response.json({ messages: [], hasMore: false }), post, [bot], [{ ...group, messages: [ask] }]);
  try {
    await act(async () => {
      store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer: "Yes" });
      store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer: "No" });
    });
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ cardId: ask.id, answered: "Yes", text: "Yes" });
    await act(async () => store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer: "No" }));
    expect(post).toHaveBeenCalledOnce();
    await act(async () => pending.shift()!(Response.json({ error: "server failed" }, { status: 500 })));
    await vi.waitFor(() => expect(store.state.acceptedSends[group.threadId]).toBeUndefined());
    await act(async () => store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer: "No" }));
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(post.mock.calls[1]![0]?.body))).toMatchObject({ cardId: ask.id, answered: "No", text: "No" });
    const saved: Message = { id: "u1", at: 2, role: "user", kind: "text", text: "No", answersCard: ask.id };
    await act(async () => pending.shift()!(Response.json({ ok: true, threadId: group.threadId, idle: true, message: saved }, { status: 202 })));
    await act(async () => store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer: "Yes" }));
    expect(post).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => { while (pending.length) pending.shift()!(Response.json({ ok: true, threadId: group.threadId, idle: true }, { status: 202 })); });
  }
});

it("keeps a reply and its quote through an idle snapshot before receipt", async () => {
  const threadId = bot.threadId;
  const quote: Message = { id: "base", at: 1, role: "bot", kind: "text", text: "Bring pinecones" };
  const saved = { ...accepted(threadId), at: 2, text: "Just the green ones", replyToId: quote.id };
  let answer!: (response: Response) => void;
  await mount(() => Response.json({ messages: [quote] }), () => new Promise((resolve) => { answer = resolve; }), [{ ...bot, busy: false, activity: "idle", messages: [quote] }]);
  await act(async () => store.dispatch({ type: "select", id: bot.id }));
  const lines = () => withAcceptedMessages(messagesOf(threadId)!, store.state.acceptedSends[threadId]);
  const lists = store.state.snapshots;
  await act(async () => store.dispatch({ type: "send", botId: bot.id, threadId, sendId: saved.sendId, text: saved.text, replyToId: quote.id }));
  expect.soft(lines().at(-1)).toMatchObject({ text: saved.text, replyToId: quote.id });
  await act(async () => store.dispatch({ type: "select", id: group.id }));
  await act(async () => store.dispatch({ type: "select", id: bot.id }));
  await act(async () => liveFrame(JSON.stringify({ kind: "hello", resumed: false, cursor: "c2" })));
  await vi.waitFor(() => expect(store.state.snapshots).toBe(lists + 1));
  expect.soft(lines().at(-1)).toMatchObject({ text: saved.text, replyToId: quote.id });
  await act(async () => answer(Response.json({ ok: true, threadId, message: saved }, { status: 202 })));
  expect(lines()).toEqual([quote, saved]);
});

it("frees a bot at once when the server kept its line without a turn", async () => {
  const saved = { ...accepted(bot.threadId), text: "Make me something." };
  let answer = (_response: Response) => {};
  await mount(() => Response.json({ messages: [], hasMore: false }), () => new Promise((resolve) => { answer = resolve; }), [{ ...bot, busy: false, activity: "idle" }]);
  await act(async () => store.dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, sendId: "s1", text: saved.text }));
  expect(store.state.bots[0]!.busy).toBe(true);
  await act(async () => answer(Response.json({ ok: true, idle: true, threadId: bot.threadId, message: saved }, { status: 202 })));
  await vi.waitFor(() => expect(store.state.bots[0]).toMatchObject({ busy: false, activity: "idle" }));
  expect(store.state.acceptedSends[bot.threadId]).toBeUndefined();
});

describe("send reject after the server accepted", () => {
  it("returns a send stopped in another window with its quote", async () => {
    const threadId = bot.threadId;
    const draftId = botDraftId(bot.id, threadId);
    const sendId = "stopped-elsewhere";
    await mount(() => Response.json({ messages: [] }), async () => Response.json({ ok: true, cancelled: true, threadId }, { status: 202 }));
    rememberQueuedDraft(sendId, { text: "follow up", attachments: [] });
    await act(async () => store.dispatch({ type: "send", botId: bot.id, threadId, sendId, text: "follow up", replyToId: "quote", keep: { draftId, text: "follow up" } }));
    expect(storedDraft(draftId)).toBe("follow up");
    expect(replyDraft(threadId)).toBe("quote");
    expect(store.state.acceptedSends[threadId]).toBeUndefined();
  });

  it("gives back the corrected words of a waiting line, with its quote and the files it keeps", async () => {
    const threadId = bot.threadId;
    const kept = { kind: "file" as const, id: "f1", path: "C:/notes/plan.txt", name: "plan.txt", size: 4 };
    const removed = { ...kept, id: "f2", path: "C:/notes/old.txt", name: "old.txt" };
    const requestText = composeMessage("the red folder", [kept, removed]);
    const text = composeMessage("the blue folder", [kept]);
    const fetch = await mount(() => Response.json({ messages: [] }));
    rememberQueuedDraft("held", { text: "the red folder", requestText, attachments: [kept, removed], replyToId: "quote" });
    fetch.mockResolvedValueOnce(Response.json({ ok: true, returned: [{ threadId, queueId: "q1", sendId: "held", text }] }));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    const draftId = botDraftId(bot.id, threadId);
    expect(storedDraft(draftId)).toBe("the blue folder");
    expect(getDraftAttachments(localStorage, draftId)).toEqual([kept]);
    expect(replyDraft(threadId)).toBe("quote");
  });

  it.each([true, false])("returns the waiting line's current helper picks on Stop, reloaded %s", async (reloaded) => {
    const threadId = bot.threadId;
    const draftId = botDraftId(bot.id, threadId);
    const fetch = await mount(() => Response.json({ messages: [] }));
    const picks = [{ id: "second", at: 0, name: "Mira" }];
    const draft = { text: "@Mira book a room", requestText: "@Mira book a room", attachments: [], mentionIds: ["second"], mentionAt: [0], picks };
    if (!reloaded) rememberQueuedDraft("waiting", draft);
    const text = reloaded ? draft.text : "@April book a room";
    const peerPicks = reloaded ? picks : [];
    fetch.mockResolvedValueOnce(Response.json({ ok: true, returned: [{ threadId, queueId: "q1", sendId: "waiting", text, peerPicks }] }));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(storedDraft(draftId)).toBe(text);
    expect(draftPicks(draftId) ?? []).toEqual(peerPicks);
  });

  it("takes the waiting lines the PC tells, live and after a reconnect", async () => {
    const threadId = bot.threadId;
    const first = { queueId: "q1", sendId: "s1", text: "the red folder", sendSeq: 2 };
    const snapshot: { queued: object } = { queued: { [threadId]: [first] } };
    await mount(() => Response.json({ messages: [] }), undefined, [bot], [group], snapshot);
    const words = () => store.state.pendingQueued[threadId]?.map((line) => line.text);
    const hear = (frame: object) => act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));
    expect(words()).toEqual(["the red folder"]);
    const again = { queueId: "q0", sendId: "s0", text: "the line before", sendSeq: 1 };
    await hear({ kind: "queue.waiting", botId: bot.id, threadId, queued: [again, { ...first, text: "the blue folder" }] });
    expect(words()).toEqual(["the line before", "the blue folder"]);
    snapshot.queued = { [threadId]: [again, { ...first, text: "the green folder" }] };
    await hear({ kind: "hello", resumed: false, cursor: "c2" });
    await vi.waitFor(() => expect(words()).toEqual(["the line before", "the green folder"]));
  });

  describe("a waiting line and a fresh list", () => {
    const threadId = bot.threadId;
    const line = (queueId: string, sendSeq: number) => ({ queueId, sendId: `send-${queueId}`, text: `words ${queueId}`, sendSeq });
    const [q1, q2, q3] = [line("q1", 1), line("q2", 2), line("q3", 3)];
    const waiting = () => store.state.pendingQueued[threadId]?.map(({ queueId }) => queueId);
    const askAgain = () => act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c2" }), lastEventId: "" }));

    async function hold(lines: object[]) {
      const snapshot: { queued: object; botsUnreadable?: boolean } = { queued: { [threadId]: lines } };
      const fetch = await mount(() => Response.json({ messages: [] }), undefined, [bot], [group], snapshot);
      return { snapshot, fetch, lists: store.state.snapshots };
    }

    it.each([
      { name: "none", told: {}, left: undefined },
      { name: "the others", told: { [threadId]: [q3, q1] }, left: ["q1", "q3"] },
    ])("keeps only what the list names: $name", async ({ told, left }) => {
      const { snapshot, lists } = await hold([q1, q2, q3]);
      expect(waiting()).toEqual(["q1", "q2", "q3"]);
      snapshot.queued = told;
      await askAgain();
      await vi.waitFor(() => expect(store.state.snapshots).toBe(lists + 1));
      expect(waiting()).toEqual(left);
    });

    it("keeps a line typed after the list was asked for", async () => {
      const { snapshot, fetch, lists } = await hold([q1]);
      snapshot.queued = {};
      const answer = fetch.getMockImplementation()!;
      let release!: () => void;
      const asked = new Promise<void>(done => { release = done; });
      fetch.mockImplementation(async (url, init) => {
        const response = await answer(url, init);
        if (url === "/api/bots?messages=200") await asked;
        return response;
      });
      await askAgain();
      await act(async () => store.dispatch({ type: "pendingQueued", threadId, ...q2 }));
      expect(waiting()).toEqual(["q1", "q2"]);
      await act(async () => release());
      await vi.waitFor(() => expect(store.state.snapshots).toBe(lists + 1));
      expect(waiting()).toEqual(["q2"]);
    });

    it("hears the updates after one that throws while the list loads", async () => {
      const { fetch, lists } = await hold([q1]);
      const reported: unknown[] = [];
      const answer = fetch.getMockImplementation()!;
      let release!: () => void;
      const asked = new Promise<void>(done => { release = done; });
      fetch.mockImplementation(async (url, init) => {
        if (url === "/api/bots?messages=200") await asked;
        return answer(url, init);
      });
      await askAgain();
      await act(async () => {
        liveFrame(JSON.stringify({ kind: "queue.cancelled", botId: bot.id, sends: 5 }));
        liveFrame(JSON.stringify({ kind: "queue.waiting", botId: bot.id, threadId, queued: [q1, q2] }));
      });
      const later = globalThis.queueMicrotask;
      vi.spyOn(globalThis, "queueMicrotask").mockImplementation(run => later(() => { try { run(); } catch (error) { reported.push(error); } }));
      await act(async () => release());
      await vi.waitFor(() => expect(store.state.snapshots).toBe(lists + 1));
      expect(waiting()).toEqual(["q1", "q2"]);
      expect(reported).toEqual([expect.any(TypeError)]);
    });

    it("keeps every line while the PC cannot read its bots", async () => {
      const { snapshot, lists } = await hold([q1]);
      Object.assign(snapshot, { queued: {}, botsUnreadable: true });
      await askAgain();
      await vi.waitFor(() => expect(store.state.snapshots).toBe(lists + 1));
      expect(waiting()).toEqual(["q1"]);
    });

    it("moves words typed in a dropped line's editor to the box", async () => {
      const { snapshot } = await hold([q1]);
      typeEdit(startEdit(threadId, { id: "q1", role: "user", kind: "text", text: q1.text }), "words I still need", []);
      snapshot.queued = {};
      await askAgain();
      await vi.waitFor(() => expect(waiting()).toBeUndefined());
      expect(storedDraft(botDraftId(bot.id, threadId))).toBe("words I still need");
    });

    it.each([
      { name: "its send id", rows: [{ sendId: q1.sendId }] },
      { name: "its queue id and 64 newer ones", rows: [{ queueId: "q1" }, ...Array.from({ length: 64 }, (_, i) => ({ queueId: `later-${i}` }))] },
    ])("keeps a correction out of the box when its line was delivered: the chat has $name", async ({ rows }) => {
      const { snapshot, lists } = await hold([q1]);
      const box = botDraftId(bot.id, threadId);
      setDraft(localStorage, box, "another line");
      const edit = startEdit(threadId, { id: "q1", sendId: q1.sendId, role: "user", kind: "text", text: q1.text });
      typeEdit(edit, "half a correction", []);
      const messages = rows.map((row, i) => ({ id: `m${i}`, at: i + 1, role: "user", kind: "text", text: q1.text, ...row }));
      Object.assign(snapshot, { queued: {}, bots: [{ ...bot, messages }] });
      await askAgain();
      await vi.waitFor(() => expect(store.state.snapshots).toBe(lists + 1));
      expect(waiting()).toBeUndefined();
      expect(storedDraft(box)).toBe("another line");
      endEdit(edit);
    });
  });

  it("releases the held draft when the bot POST and recovery both fail", async () => {
    await mount(() => Response.json({ messages: [], hasMore: false }));
    const sendId = "failed-draft";
    const draft = { text: "hello", attachments: [] };
    rememberQueuedDraft(sendId, draft);
    const onError = vi.fn();
    await act(async () => store.dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text: draft.text, sendId, onError }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(takeQueuedDraft(sendId)).toBeUndefined();
  });

  it("consumes a promoted receipt when accepted-send recovery finds its message", async () => {
    await mount((thread) => Response.json({ messages: [accepted(thread)], hasMore: false }));
    await act(async () => store.dispatch({ type: "pendingQueued", threadId: bot.threadId, queueId: "q1", text: "hello", sendId: "s1" }));
    await act(async () => store.dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text: "hello", sendId: "s1", queueId: "q1" }));
    await vi.waitFor(() => expect(messagesOf(bot.threadId)).toEqual([accepted(bot.threadId)]));
    expect(store.state.pendingQueued[bot.threadId]).toBeUndefined();
  });

  it("cancels the originating thread after the bot switches tasks", async () => {
    const fetch = await mount(() => Response.json({ messages: [], hasMore: false }));
    let finish!: (response: Response) => void;
    const deletion = new Promise<Response>((resolve) => { finish = resolve; });
    const route = fetch.getMockImplementation()!;
    fetch.mockImplementation((url: string, init?: RequestInit) => init?.method === "DELETE" ? deletion : route(url, init));
    await act(async () => store.dispatch({ type: "pendingQueued", threadId: bot.threadId, queueId: "q1", text: "hello" }));
    await act(async () => store.dispatch({ type: "cancelQueued", botId: bot.id, threadId: bot.threadId, queueId: "q1" }));
    await act(async () => store.dispatch({ type: "botPatched", bot: { ...bot, threadId: "other-task" } }));
    await act(async () => finish(Response.json({ cancelled: true })));
    await vi.waitFor(() => expect(store.state.pendingQueued[bot.threadId]).toBeUndefined());
    expect(store.state.bots[0]!.threadId).toBe("other-task");
  });

  it.each(sends)("$name settles without restoring the draft", async ({ threadId, action }) => {
    const fetch = await mount((thread) => Response.json({ messages: [accepted(thread)], hasMore: false }));
    const onError = vi.fn();
    await act(async () => store.dispatch(action(onError) as never));
    await vi.waitFor(() => expect(messagesOf(threadId)).toEqual([accepted(threadId)]));
    expect(fetch).toHaveBeenCalledWith(`/api/threads/${threadId}/messages?limit=200`, expect.anything());
    expect(store.state.acceptedSends[threadId]).toBeUndefined();
    expect(store.state.error).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(sends)("$name still restores the draft when the lookup fails", async ({ threadId, action }) => {
    await mount(() => Response.json({ error: "down" }, { status: 500 }));
    const onError = vi.fn();
    await act(async () => store.dispatch(action(onError) as never));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(store.state.acceptedSends[threadId]).toBeUndefined();
    expect(store.state.error).toBe("Can't reach Wink. Check your connection.");
    expect(messagesOf(threadId)).toEqual([]);
  });

  it.each(sends)("$name restores the draft when the same sendId carries other text", async ({ threadId, action }) => {
    await mount((thread) => Response.json({ messages: [{ ...accepted(thread), text: "other" }], hasMore: false }));
    const onError = vi.fn();
    await act(async () => store.dispatch(action(onError) as never));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(messagesOf(threadId)).toEqual([]);
  });

  it.each(sends)("$name settles from local state without a lookup", async ({ threadId, action }) => {
    let reject!: (cause: Error) => void;
    const fetch = await mount(
      () => Response.json({ messages: [], hasMore: false }),
      () => new Promise<Response>((_, fail) => { reject = fail; }),
    );
    const onError = vi.fn();
    await act(async () => store.dispatch(action(onError) as never));
    await act(async () => {
      FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "message", threadId, message: accepted(threadId) }), lastEventId: "e2" });
    });
    await act(async () => reject(new TypeError("Load failed")));
    await vi.waitFor(() => expect(store.state.acceptedSends[threadId]).toBeUndefined());
    expect(fetch).not.toHaveBeenCalledWith(`/api/threads/${threadId}/messages?limit=200`, expect.anything());
    expect(messagesOf(threadId)).toEqual([accepted(threadId)]);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(sends)("$name restores the draft when the lookup lacks the message", async ({ threadId, action }) => {
    await mount(() => Response.json({ messages: [], hasMore: false }));
    const onError = vi.fn();
    await act(async () => store.dispatch(action(onError) as never));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(messagesOf(threadId)).toEqual([]);
  });

  it.each(sends)("$name adds the message once when SSE and the lookup both deliver it", async ({ threadId, action }) => {
    let answer!: () => void;
    let asked = false;
    await mount(
      (thread) =>
        new Promise<Response>((done) => {
          asked = true;
          answer = () => done(Response.json({ messages: [accepted(thread)], hasMore: false }));
        }),
    );
    const onError = vi.fn();
    await act(async () => store.dispatch(action(onError) as never));
    await vi.waitFor(() => expect(asked).toBe(true));
    await act(async () => {
      FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "message", threadId, message: accepted(threadId) }), lastEventId: "e2" });
    });
    await act(async () => answer());
    await vi.waitFor(() => expect(store.state.acceptedSends[threadId]).toBeUndefined());
    expect(messagesOf(threadId)).toEqual([accepted(threadId)]);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(sends)("$name restores the draft when the lookup hangs past the timeout", async ({ threadId, action }) => {
    await mount(
      (_, init) =>
        new Promise<Response>((_, fail) => init?.signal?.addEventListener("abort", () => fail(init.signal!.reason))),
    );
    vi.useFakeTimers();
    // Native AbortSignal.timeout ignores fake timers.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    try {
      const onError = vi.fn();
      await act(async () => store.dispatch(action(onError) as never));
      await act(async () => vi.advanceTimersByTimeAsync(4_999));
      expect(onError).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(onError).toHaveBeenCalledOnce();
      expect(messagesOf(threadId)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a group line nobody answers", () => {
  const idle = { ...group, busyBotId: undefined } as Group;
  const line = (sendId: string): Message => ({ ...accepted(idle.threadId), id: `m-${sendId}`, sendId, text: "hi" });
  const receipt = (body: object) => async (init?: RequestInit) =>
    Response.json({ ok: true, threadId: idle.threadId, message: line(JSON.parse(String(init?.body)).sendId), ...body });
  const sendHi = (sendId: string) =>
    act(async () => store.dispatch({ type: "sendGroup", groupId: idle.id, text: "hi", sendId, threadId: idle.threadId }));

  it.each(["receipt", "history"])("confirms delivery exactly once from the %s", async via => {
    const saved = via === "history";
    await mount(() => Response.json({ messages: saved ? [line("s1")] : [], hasMore: false }),
      saved ? undefined : receipt({ idle: true }), [bot], [idle]);
    const onAccepted = vi.fn();
    const onError = vi.fn();
    await act(async () => store.dispatch({
      type: "sendGroup", groupId: idle.id, threadId: idle.threadId, sendId: "s1", text: "hi", onAccepted, onError,
    }));
    await vi.waitFor(() => expect(messagesOf(idle.threadId)).toEqual([line("s1")]));
    expect(onAccepted).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps Thinking while a turn is coming", async () => {
    await mount(() => Response.json({ messages: [], hasMore: false }), receipt({ idle: false }), [bot], [idle]);
    await sendHi("s1");
    await vi.waitFor(() => expect(messagesOf(idle.threadId)).toEqual([line("s1")]));
    expect(store.state.acceptedSends[idle.threadId]).toEqual([expect.objectContaining({ sendId: "s1", kind: "thinking" })]);
  });

  it("drops Thinking when the server starts no turn", async () => {
    await mount(() => Response.json({ messages: [], hasMore: false }), receipt({ idle: true }), [bot], [idle]);
    await sendHi("s1");
    await vi.waitFor(() => expect(messagesOf(idle.threadId)).toEqual([line("s1")]));
    expect(store.state.acceptedSends[idle.threadId]).toBeUndefined();
  });

  it("drains the next held room line when the idle send's POST response is lost", async () => {
    let loseResponse!: (error: Error) => void;
    const post = vi.fn(receipt({ idle: true })).mockImplementationOnce(() =>
      new Promise<Response>((_, reject) => { loseResponse = reject; }));
    const page = vi.fn(() => Response.json({ messages: [] }));
    await mount(page, post, [bot], [idle]);
    await sendHi("s1");
    await act(async () => liveFrame(JSON.stringify({ kind: "message", threadId: idle.threadId, message: line("s1") })));
    expect(messagesOf(idle.threadId)).toEqual([line("s1")]);
    expect(store.state.acceptedSends[idle.threadId]).toEqual([expect.objectContaining({ sendId: "s1", kind: "thinking" })]);
    const held = { text: "next", requestText: "next", sendId: "s2", threadId: idle.threadId, revision: 1, attachments: [] };
    localStorage.setItem("omb-room-holds", JSON.stringify({ [`group:${idle.id}:${idle.threadId}`]: [held] }));
    await act(async () => {
      liveFrame(JSON.stringify({ kind: "group.send.idle", threadId: idle.threadId, sendId: "s1" }));
      loseResponse(new TypeError("Load failed"));
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(post.mock.calls[1]![0]?.body))).toMatchObject({ text: "next", sendId: "s2" });
    expect(store.state.acceptedSends[idle.threadId]).toBeUndefined();
    expect(messagesOf(idle.threadId)?.filter((message) => message.sendId === "s1")).toEqual([line("s1")]);
    expect(page).not.toHaveBeenCalled();
  });

  it("drops Thinking when the turn ends before any member starts", async () => {
    await mount(() => Response.json({ messages: [], hasMore: false }), receipt({ idle: false }), [bot], [idle]);
    await sendHi("s1");
    await vi.waitFor(() => expect(messagesOf(idle.threadId)).toEqual([line("s1")]));
    await act(async () => store.dispatch({ type: "groupPatched", group: { id: idle.id, working: true } }));
    expect(store.state.acceptedSends[idle.threadId]).toEqual([expect.objectContaining({ sendId: "s1", kind: "thinking" })]);
    await act(async () => store.dispatch({ type: "groupPatched", group: { id: idle.id, working: false } }));
    expect(store.state.acceptedSends[idle.threadId]).toBeUndefined();
  });

  it("names the card when a question card is tapped", async () => {
    const ask = { id: "ask", at: 1, role: "bot", kind: "options", from: { botId: bot.id, name: "Bot", color: "green" }, card: { title: "Q", subtitle: "Prod?", options: ["Yes"], askUser: true } } as Message;
    const post = vi.fn(receipt({ idle: false }));
    await mount(() => Response.json({ messages: [], hasMore: false }), post, [bot], [{ ...idle, messages: [ask] }]);
    await act(async () => store.dispatch({ type: "answerGroupCard", groupId: idle.id, messageId: ask.id, answer: "Yes" }));
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ text: "Yes", cardId: ask.id });
  });

  it("sends a held line when its room settles with the room closed", async () => {
    const held = { text: "next", requestText: "next", sendId: "h1", threadId: idle.threadId, revision: 1, attachments: [] };
    localStorage.setItem("omb-room-holds", JSON.stringify({ [`group:${idle.id}:${idle.threadId}`]: [held, { ...held, sendId: "h2", text: "last", requestText: "last" }] }));
    const post = vi.fn(receipt({ idle: false }));
    await mount(() => Response.json({ messages: [], hasMore: false }), post, [bot], [{ ...idle, working: true } as Group]);
    expect(post).not.toHaveBeenCalled();
    await act(async () => store.dispatch({ type: "groupPatched", group: { id: idle.id, working: false } }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(post.mock.calls[0]![0]?.body))).toMatchObject({ text: "next", sendId: "h1" });
    expect(JSON.parse(localStorage.getItem("omb-room-holds")!)[`group:${idle.id}:${idle.threadId}`]).toEqual([expect.objectContaining({ sendId: "h2" })]);
  });

  it("names the newest line for Stop until the group's state has it", async () => {
    const busy = { ...idle, busyBotId: bot.id, dispatchKey: "m-s0", messages: [line("s0")] } as Group;
    const fetch = await mount(() => Response.json({ messages: [], hasMore: false }), receipt({ idle: false }), [bot], [busy]);
    const route = fetch.getMockImplementation()!;
    fetch.mockImplementation((url: string, init?: RequestInit) =>
      String(url).endsWith("/interrupt") ? Promise.resolve(Response.json({ ok: true })) : route(url, init));
    await sendHi("s1");
    await vi.waitFor(() => expect(store.state.acceptedSends[idle.threadId]).toBeUndefined());
    await act(async () => store.dispatch({ type: "interruptGroup", groupId: idle.id }));
    expect(fetch).toHaveBeenCalledWith(`/api/groups/${idle.id}/interrupt`, expect.objectContaining({
      body: JSON.stringify({ threadId: idle.threadId, dispatchKey: "m-s0", sendId: "s1" }),
    }));
  });

  it("drops Thinking for a line sent after Stop", async () => {
    const fetch = await mount(() => Response.json({ messages: [], hasMore: false }), receipt({ idle: true }), [bot], [idle]);
    const route = fetch.getMockImplementation()!;
    fetch.mockImplementation((url: string, init?: RequestInit) =>
      String(url).endsWith("/interrupt") ? Promise.resolve(Response.json({ ok: true })) : route(url, init));
    await sendHi("s1");
    await vi.waitFor(() => expect(messagesOf(idle.threadId)).toEqual([line("s1")]));
    await act(async () => store.dispatch({ type: "interruptGroup", groupId: idle.id }));
    await sendHi("s2");
    await vi.waitFor(() => expect(messagesOf(idle.threadId)).toEqual([line("s1"), line("s2")]));
    expect(store.state.acceptedSends[idle.threadId]).toBeUndefined();
    expect(store.state.error).toBeNull();
  });
});

describe("update reload during a send", () => {
  function gate<T>() {
    let open!: (value: T | PromiseLike<T>) => void;
    let fail!: (cause: Error) => void;
    const promise = new Promise<T>((done, reject) => {
      open = done;
      fail = reject;
    });
    return { promise, open, fail };
  }
  const settled = (threadId: string) => Response.json({ ok: true, threadId, message: accepted(threadId) });
  const dispatchSend = (name: (typeof sends)[number]["name"], onError: () => void) =>
    act(async () =>
      store.dispatch(
        name === "send"
          ? { type: "send", botId: bot.id, text: "hello", sendId: "s1", threadId: bot.threadId, onError }
          : { type: "sendGroup", groupId: group.id, text: "hello", sendId: "s1", threadId: group.threadId, onError },
      ),
    );

  it.each(sends)("$name holds the reload until its POST answers", async ({ name, threadId }) => {
    const post = gate<Response>();
    await mount(() => Response.json({ messages: [], hasMore: false }), () => post.promise);
    expect(reloadHeld()).toBe(false);
    await dispatchSend(name, vi.fn());
    expect(reloadHeld()).toBe(true);
    await act(async () => post.open(settled(threadId)));
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
    expect(messagesOf(threadId)).toEqual([accepted(threadId)]);
  });

  it.each(sends)("$name holds the reload through the lookup after a dropped POST", async ({ name, threadId }) => {
    const lookup = gate<Response>();
    let asked = false;
    await mount(() => {
      asked = true;
      return lookup.promise;
    });
    await dispatchSend(name, vi.fn());
    await vi.waitFor(() => expect(asked).toBe(true));
    expect(reloadHeld()).toBe(true);
    await act(async () => lookup.open(Response.json({ messages: [accepted(threadId)], hasMore: false })));
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
    expect(messagesOf(threadId)).toEqual([accepted(threadId)]);
  });

  it.each(sends)("$name releases the reload only after the draft is restored", async ({ name, threadId }) => {
    const lookup = gate<Response>();
    let asked = false;
    await mount(() => {
      asked = true;
      return lookup.promise;
    });
    let heldAtRestore: boolean | null = null;
    const onError = vi.fn(() => {
      heldAtRestore = reloadHeld();
    });
    await dispatchSend(name, onError);
    await vi.waitFor(() => expect(asked).toBe(true));
    await act(async () => lookup.open(Response.json({ messages: [], hasMore: false })));
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
    expect(onError).toHaveBeenCalledOnce();
    expect(heldAtRestore).toBe(true);
    expect(messagesOf(threadId)).toEqual([]);
  });

  it("holds a 1:1 send through its re-POST", async () => {
    const posts = [gate<Response>(), gate<Response>(), gate<Response>(), gate<Response>()];
    let calls = 0;
    await mount(() => Response.json({ messages: [], hasMore: false }), () => posts[calls++]!.promise);
    let heldAtRestore: boolean | null = null;
    const onError = vi.fn(() => {
      heldAtRestore = reloadHeld();
    });
    const send = (sendId: string) =>
      act(async () => store.dispatch({ type: "send", botId: bot.id, text: "hello", sendId, threadId: bot.threadId, onError }));

    await send("s5");
    await act(async () => posts[0]!.fail(new TypeError("Load failed")));
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(reloadHeld()).toBe(true);
    await act(async () => posts[1]!.open(settled(bot.threadId)));
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
    expect(onError).not.toHaveBeenCalled();

    await send("s6");
    await act(async () => posts[2]!.fail(new TypeError("Load failed")));
    await vi.waitFor(() => expect(calls).toBe(4));
    expect(reloadHeld()).toBe(true);
    await act(async () => posts[3]!.fail(new TypeError("Load failed")));
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
    expect(onError).toHaveBeenCalledOnce();
    expect(heldAtRestore).toBe(true);
  });

  it("holds the reload for a write until it answers, not for a read", async () => {
    const write = gate<Response>();
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => (init?.method ? write.promise : Promise.resolve(Response.json({})))));
    const read = api("/api/bots");
    expect(reloadHeld()).toBe(false);
    await read;
    const edit = api("/api/messages/m1", { method: "PATCH", body: "{}" });
    expect(reloadHeld()).toBe(true);
    write.open(Response.json({ ok: true }));
    await edit;
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
  });

  it.each<{ name: string; card: OptionCardData; path: string }>([
    { name: "live ask", card: { title: "Q", subtitle: "", options: [], requestId: "r1" }, path: "/api/bots/b1/respond" },
    { name: "quiz", card: { title: "Q", subtitle: "", options: [] }, path: "/api/bots/b1/messages" },
  ])("holds the reload until a $name answer is posted", async ({ card, path }) => {
    const post = gate<Response>();
    const asking: Bot = { ...bot, messages: [{ id: "m-card", at: 1, role: "bot", kind: "options", card }] };
    const fetch = await mount(() => Response.json({ messages: [], hasMore: false }), () => post.promise, [asking]);
    await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: "m-card", answer: "Yes" }));
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: "POST" }));
    expect(reloadHeld()).toBe(true);
    await act(async () => post.open(Response.json({ ok: true })));
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
  });

  it("ties an older question card's answer to its question", async () => {
    const card = (subtitle: string): OptionCardData => ({ title: "Q", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true });
    const asking: Bot = {
      ...bot,
      messages: [
        { id: "m-old", at: 1, role: "bot", kind: "options", card: card("Ship it?") },
        { id: "m-new", at: 2, role: "bot", kind: "options", card: card("Which branch?") },
      ],
    };
    const fetch = await mount(() => Response.json({ messages: [], hasMore: false }), async () => Response.json({ ok: true }), [asking]);
    await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: "m-old", answer: "Yes" }));
    const posted = fetch.mock.calls.find(([url, init]) => url === "/api/bots/b1/messages" && init?.method === "POST");
    expect(JSON.parse(String(posted?.[1]?.body))).toMatchObject({ text: "Re: “Ship it?”\nYes", threadId: "t-bot" });
  });

  it.each([
    { name: "already settled on screen", answered: "Answered in chat", status: 200 },
    { name: "settled on the server only", answered: undefined, status: 409 },
  ])("sends nothing for a stale tap on a question $name", async ({ answered, status }) => {
    const card: OptionCardData = { title: "Q", subtitle: "Ship it?", options: ["Yes", "No"], askUser: true, staysOpen: true, ...(answered && { answered }) };
    const asking: Bot = { ...bot, messages: [{ id: "m-card", at: 1, role: "bot", kind: "options", card }] };
    const fetch = await mount(() => Response.json({ messages: [], hasMore: false }), async () => Response.json({ ok: true }), [asking]);
    const route = fetch.getMockImplementation()!;
    const settled: Message = { id: "m-card", at: 1, role: "bot", kind: "options", card: { ...card, answered: "Answered in chat" } };
    fetch.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === "PATCH" || (init?.method === "POST" && url === "/api/bots/b1/messages")
        ? Promise.resolve(Response.json({ error: "question already settled", message: settled }, { status })) : route(url, init));
    await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: "m-card", answer: "Yes" }));
    await act(async () => {});
    expect(fetch.mock.calls.some(([url, init]) => url === "/api/bots/b1/messages" && init?.method === "POST")).toBe(status === 409);
    expect(fetch.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
    expect(store.state.bots[0]?.messages[0]?.card?.answered).toBe("Answered in chat");
    expect(store.state.error).toBeNull();
  });

  it.each([
    { name: "bot", action: { type: "dismissCard", botId: bot.id, messageId: "m-card" }, path: "/api/bots/b1/cards/m-card" },
    { name: "room", action: { type: "dismissGroupCard", groupId: group.id, messageId: "m-card" }, path: "/api/groups/g1/cards/m-card" },
  ] as const)("holds the reload until a dismissed $name card is saved", async ({ action, path }) => {
    const save = gate<Response>();
    const card: OptionCardData = { title: "Q", subtitle: "", options: [] };
    const asking: Bot = { ...bot, messages: [{ id: "m-card", at: 1, role: "bot", kind: "options", card }] };
    const fetch = await mount(() => Response.json({ messages: [], hasMore: false }), undefined, [asking]);
    const route = fetch.getMockImplementation()!;
    fetch.mockImplementation((url: string, init?: RequestInit) => (init?.method === "PATCH" ? save.promise : route(url, init)));
    await act(async () => store.dispatch(action));
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: "PATCH" }));
    expect(reloadHeld()).toBe(true);
    await act(async () => save.open(Response.json({ ok: true })));
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
  });
});

describe("send while the server holds the thread", () => {
  const text = 'look\n\n<attached-image path="/a/1.png" />';
  const queued = () => Response.json({ ok: true, queued: true, queueId: "q1", threadId: bot.threadId }, { status: 202 });

  it("paints one bubble when a bot that looked idle queues the send", async () => {
    await mount(() => Response.json({ messages: [], hasMore: false }), async () => queued(), [
      { ...bot, busy: false, activity: "idle" },
    ]);
    const draft = { text: "look", attachments: [] };
    rememberQueuedDraft("s1", draft);
    await act(async () => store.dispatch({ type: "send", botId: bot.id, text, sendId: "s1", threadId: bot.threadId }));
    await vi.waitFor(() => expect(store.state.pendingQueued[bot.threadId]).toHaveLength(1));
    expect(takeQueuedDraft("s1")).toEqual(draft);
    const painted = withAcceptedMessages([], store.state.acceptedSends[bot.threadId], store.state.pendingQueued[bot.threadId]);
    expect(painted.map((message) => message.text)).toEqual([text]);
  });

  it.each([new TypeError("Load failed"), new ConnectionError()])("keeps a queued send when the phone drops the POST response with %s", async (failure) => {
    const bodies: unknown[] = [];
    await mount(
      () => Response.json({ messages: [], hasMore: false }),
      async (init) => {
        bodies.push(JSON.parse(String(init?.body)));
        if (bodies.length === 1) throw failure;
        return queued();
      },
    );
    const onError = vi.fn();
    await act(async () =>
      store.dispatch({ type: "send", botId: bot.id, text: "it sent twice", sendId: "s2", threadId: bot.threadId, onError }),
    );
    await vi.waitFor(() => expect(store.state.pendingQueued[bot.threadId]).toEqual([expect.objectContaining({ queueId: "q1" })]));
    expect(bodies).toEqual([expect.objectContaining({ sendId: "s2" }), expect.objectContaining({ sendId: "s2" })]);
    expect(onError).not.toHaveBeenCalled();
    expect(store.state.error).toBeNull();
  });

  it("paints a send another window queued, once, from the snapshot", async () => {
    await mount(() => Response.json({ messages: [], hasMore: false }), undefined, [bot], [group], {
      queued: { [bot.threadId]: [{ queueId: "q1", text: "after this", sendId: "s1" }] },
    });
    await vi.waitFor(() => expect(store.state.pendingQueued[bot.threadId]).toHaveLength(1));
    const painted = withAcceptedMessages([], store.state.acceptedSends[bot.threadId], store.state.pendingQueued[bot.threadId]);
    expect(painted.map((message) => message.text)).toEqual(["after this"]);
  });

  it("asks only an after-this-turn send to wait, and paints it waiting", async () => {
    const bodies: unknown[] = [];
    let release!: (response: Response) => void;
    await mount(
      () => Response.json({ messages: [], hasMore: false }),
      (init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return bodies.length === 1 ? Promise.resolve(queued()) : new Promise<Response>((done) => (release = done));
      },
    );
    await act(async () => store.dispatch({ type: "send", botId: bot.id, text: "now", sendId: "s5", threadId: bot.threadId }));
    await act(async () =>
      store.dispatch({ type: "send", botId: bot.id, text: "later", sendId: "s6", threadId: bot.threadId, after: true }),
    );
    expect(bodies[0]).not.toHaveProperty("deliver");
    expect(bodies[1]).toMatchObject({ sendId: "s6", deliver: "after" });
    expect(store.state.acceptedSends[bot.threadId]).toEqual([expect.objectContaining({ sendId: "s6", kind: "sends-next", after: true })]);
    await act(async () => release(Response.json({ ok: true, queued: true, queueId: "q6", threadId: bot.threadId }, { status: 202 })));
    await vi.waitFor(() => expect(store.state.pendingQueued[bot.threadId]?.map((entry) => entry.queueId)).toEqual(["q1", "q6"]));
  });

  it("does not re-POST a send stopped while its lookup was pending", async () => {
    let answer!: () => void;
    let asked = false;
    const post = vi.fn(async () => {
      throw new TypeError("Load failed");
    });
    await mount(
      () =>
        new Promise<Response>((done) => {
          asked = true;
          answer = () => done(Response.json({ messages: [], hasMore: false }));
        }),
      post,
      [{ ...bot, busy: false, activity: "idle" }],
    );
    const onError = vi.fn();
    await act(async () => store.dispatch({ type: "send", botId: bot.id, text: "hello", sendId: "s3", threadId: bot.threadId, onError }));
    await vi.waitFor(() => expect(asked).toBe(true));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    await act(async () => answer());
    await vi.waitFor(() => expect(store.state.acceptedSends[bot.threadId]).toBeUndefined());
    expect(post).toHaveBeenCalledOnce();
  });

  // The interrupt can reach the server before the send does, or after the
  // send was queued behind a turn still starting; neither may run later.
  it("cancels a send on the server when Stop beats its receipt", async () => {
    const fetch = await mount(
      () => Response.json({ messages: [], hasMore: false }),
      () => new Promise<Response>(() => {}),
      [{ ...bot, busy: false, activity: "idle" }],
    );
    await act(async () => store.dispatch({ type: "send", botId: bot.id, text: "hello", sendId: "s4", threadId: bot.threadId }));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(fetch).toHaveBeenCalledWith("/api/bots/b1/queue/s4?stop=1", expect.objectContaining({ method: "DELETE" }));
    expect(fetch).toHaveBeenCalledWith("/api/bots/b1/interrupt", expect.objectContaining({ method: "POST" }));
  });
});

describe("stop", () => {
  const botFrame = (busy: boolean) =>
    act(async () => {
      FakeEventSource.last!.onmessage!({
        data: JSON.stringify({ kind: "bot", bot: { id: bot.id, busy, activity: busy ? "working" : "idle" } }),
        lastEventId: "",
      });
    });
  const busyNow = () => store.state.bots[0]!.busy;

  async function mountStop(interrupt: () => Promise<Response>, bots: Bot[] = [bot]) {
    const fetch = await mount(
      () => Response.json({ messages: [], hasMore: false }),
      () => new Promise<Response>(() => {}),
      bots,
    );
    const base = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url: string, init?: RequestInit) =>
      String(url).endsWith("/interrupt") ? interrupt() : base(url, init),
    );
    return () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/interrupt")).length;
  }

  it("goes idle at once and holds through busy frames until the server is idle", async () => {
    await mountStop(() => new Promise<Response>(() => {}));
    expect(busyNow()).toBe(true);
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(busyNow()).toBe(false);
    await botFrame(true);
    expect(busyNow()).toBe(false);
    await botFrame(false);
    await botFrame(true);
    expect(busyNow()).toBe(true);
  });

  it("uses the dispatch frame for Stop before the bot record catches up", async () => {
    await mountStop(async () => Response.json({ ok: true }), [{ ...bot, dispatchKey: "previous" }]);
    const createdAt = new Date().toISOString();
    await act(async () => liveFrame(JSON.stringify({ kind: "turn.dispatch", threadId: bot.threadId, seq: 2, createdAt })));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(fetch).toHaveBeenCalledWith("/api/bots/b1/interrupt", expect.objectContaining({
      body: JSON.stringify({ threadId: bot.threadId, dispatchKey: createdAt, requireSettled: false }),
    }));
  });

  it("offers Stop again immediately when a newer turn kept running", async () => {
    const interrupts = await mountStop(async () => Response.json({ ok: true, stopped: false }));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(busyNow()).toBe(true);
    expect(store.state.stoppingBots[bot.id]).toBeUndefined();
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(interrupts()).toBe(2);
  });

  it("keeps the hold for a successful ordinary Stop until the idle frame", async () => {
    await mountStop(async () => Response.json({ ok: true, returned: [] }));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    await botFrame(true);
    expect(busyNow()).toBe(false);
    await botFrame(false);
    expect(store.state.stoppingBots[bot.id]).toBeUndefined();
  });

  it("sends one interrupt for repeat stops", async () => {
    const interrupts = await mountStop(() => new Promise<Response>(() => {}));
    for (let i = 0; i < 3; i++) await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(interrupts()).toBe(1);
  });

  it("gives a new send its own Stop after stopping the last one", async () => {
    const interrupts = await mountStop(async () => Response.json({ ok: true }), [{ ...bot, busy: false, activity: "idle" }]);
    const send = (sendId: string) =>
      act(async () => store.dispatch({ type: "send", botId: bot.id, text: "hello", sendId, threadId: bot.threadId }));
    await send("s5");
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(busyNow()).toBe(false);
    await send("s6");
    await botFrame(true);
    expect(busyNow()).toBe(true);
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    expect(interrupts()).toBe(2);
  });

  it("shows the error and the running turn when Stop fails", async () => {
    await mountStop(async () => Response.json({ error: "stop failed" }, { status: 500 }));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
    await vi.waitFor(() => expect(store.state.error).toBe("Wink couldn't finish that. Try again."));
    expect(busyNow()).toBe(true);
  });
});

describe("room folder lock on the event stream", () => {
  const groupFrame = (patch: Partial<Group>) =>
    act(async () => {
      FakeEventSource.last!.onmessage!({
        data: JSON.stringify({ kind: "group", group: { id: group.id, ...patch } }),
        lastEventId: "",
      });
    });
  const pinnedNow = () => store.state.groups.find((g) => g.id === group.id)!.pinnedCwd;

  async function mountPinned() {
    await mount(() => Response.json({ messages: [], hasMore: false }));
    await groupFrame({ pinnedCwd: "C:/old" });
    expect(pinnedNow()).toBe("C:/old");
  }

  it("clears the folder when a new task frame carries no pinnedCwd", async () => {
    await mountPinned();
    await groupFrame({ threadId: "t-group-2" });
    expect(pinnedNow()).toBeUndefined();
  });

  it("keeps a null pinnedCwd", async () => {
    await mountPinned();
    await groupFrame({ pinnedCwd: null });
    expect(pinnedNow()).toBeNull();
  });

  it("sets a new folder", async () => {
    await mountPinned();
    await groupFrame({ pinnedCwd: "C:/new" });
    expect(pinnedNow()).toBe("C:/new");
  });

  it("stops saying that guests can read when a frame carries no visitors", async () => {
    const visitorsNow = () => store.state.groups.find((g) => g.id === group.id)!.visitors;
    await mount(() => Response.json({ messages: [], hasMore: false }));
    await groupFrame({ visitors: { since: 4, here: 1 } });
    expect(visitorsNow()).toEqual({ since: 4, here: 1 });
    await groupFrame({ name: "After the end" });
    expect(visitorsNow()).toBeUndefined();
  });
});
