// @vitest-environment happy-dom
// A phone can throw a page away while its send is still on the way to the PC.
// Each page() below is a fresh page load: new modules, same localStorage.
import { afterEach, expect, it, vi } from "vitest";

import type { Bot, Group, Message } from "./store";
import { retryWaiting } from "./waiting-sends";
import { setRoomHolds, unconfirmedSends as waiting } from "@/lib/drafts";

it("keeps connection failures and temporary HTTP failures in line", () => {
  expect(retryWaiting(new TypeError("offline"))).toBe(true);
  for (const status of [408, 425, 429, 500, 502, 503, 504, 599]) expect(retryWaiting({ status })).toBe(true);
  for (const status of [400, 403, 409, 413, 422]) expect(retryWaiting({ status })).toBe(false);
});

const bot = {
  id: "b1",
  threadId: "t-bot",
  name: "Bot",
  busy: false,
  messages: [],
  modelSelection: { instanceId: "inst", model: "m" },
} as unknown as Bot;
const group = {
  id: "g1",
  threadId: "t-group",
  name: "Room",
  memberIds: ["b1"],
  messages: [],
} as unknown as Group;
const sentRow = (threadId: string): Message => ({ id: `m-${threadId}`, at: 1, role: "user", kind: "text", text: "hello", sendId: "s1" });

type Post = { path: string; body: Record<string, unknown> };
let teardown: (() => Promise<void>) | null = null;

afterEach(async () => {
  await teardown?.();
  teardown = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function page(answer: (post: Post) => Promise<Response>, conversations: { bots?: Bot[]; groups?: Group[] } = {}) {
  await teardown?.();
  vi.resetModules();
  const [{ act, createElement }, { createRoot }, { StoreProvider, useStore }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
    import("./store"),
  ]);
  let source: { onmessage: ((event: { data: string; lastEventId: string }) => void) | null } | null = null;
  class FakeEventSource {
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    close = vi.fn();
    constructor() {
      source = this;
    }
  }
  const posts: Post[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: conversations.bots ?? [bot], groups: conversations.groups ?? [group], computerControl: {} });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      const post = { path, body: JSON.parse(String(init.body)) };
      posts.push(post);
      return answer(post);
    }
    if (/^\/api\/threads\/[\w-]+\/messages\?/.test(path)) return Response.json({ messages: [] });
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  teardown = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    source!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  const settle = () => act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  await settle();
  return { store: () => store, posts, act, settle };
}

const never = () => new Promise<Response>(() => {});
const receipt = (threadId: string) => async () => Response.json({ ok: true, threadId, message: sentRow(threadId) });

const sends = [
  {
    name: "bot chat",
    path: "/api/bots/b1/messages",
    threadId: bot.threadId,
    action: { type: "send", botId: bot.id, text: "hello", sendId: "s1", threadId: bot.threadId, keep: { draftId: "bot:b1:t-bot", text: "hello" } },
  },
  {
    name: "room",
    path: "/api/groups/g1/messages",
    threadId: group.threadId,
    action: { type: "sendGroup", groupId: group.id, text: "hello", sendId: "s1", threadId: group.threadId, keep: { draftId: "group:g1:t-group", text: "hello" } },
  },
] as const;

function saveCommand(commandId: string, chatId = bot.threadId, botId = bot.id, type = "message.dispatch") {
  const key = "wink.unanswered:/api/t3/screen/" + botId + "/version:" + commandId;
  const payload = { type, commandId, threadId: "version", messageId: "m-" + commandId, text: commandId };
  localStorage.setItem(key, JSON.stringify({ at: Date.now(), chatId, payload }));
  return key;
}

it("returns an unanchored room line when a newer message arrived, but honors its own receipt", async () => {
  const { keepUnconfirmedSend, failedComposerSends } = await import("@/lib/unsent");
  const { threadId, keep: { draftId } } = sends[1].action;
  for (const sendId of ["s1", "s2"]) {
    keepUnconfirmedSend(draftId, { sendId, threadId, text: sendId, requestText: sendId,
      sending: { groupId: group.id, waiting: true, actedAt: 10 } });
  }
  const messages = [sentRow(threadId), { ...sentRow(threadId), id: "later", sendId: "other", at: 20 }];
  const back = await page(receipt(threadId), { groups: [{ ...group, messages }] });
  await back.act(async () => back.store().dispatch({ type: "connected", value: true }));
  await vi.waitFor(() => expect(waiting()).toEqual([]));
  expect(back.posts).toEqual([]);
  expect(failedComposerSends(draftId).map(row => row.sendId)).toEqual(["s2"]);
});

it("waits for this chat's earlier commands, then releases the line even when a Stop leaves a draft", async () => {
  const live = await page(receipt(bot.threadId));
  await live.act(async () => live.store().dispatch({ type: "connected", value: true }));
  saveCommand("other", "other-task");
  saveCommand("another", bot.threadId, "b11");
  saveCommand("old", bot.threadId, bot.id, "draft");
  const first = saveCommand("first");
  const second = saveCommand("second");
  await live.act(async () => live.store().dispatch(sends[0].action));
  expect(live.posts).toEqual([]);
  await live.act(async () => {
    localStorage.removeItem(second);
    window.dispatchEvent(new StorageEvent("storage", { key: second }));
  });
  expect(live.posts).toEqual([]);
  await live.act(async () => {
    saveCommand("first", bot.threadId, bot.id, "draft");
    window.dispatchEvent(new StorageEvent("storage", { key: first }));
  });
  await vi.waitFor(() => expect(live.posts.map(p => p.body.text)).toEqual(["hello"]));
  expect(localStorage.getItem(first)).toContain("draft");
});

it("releases the line when this window recovers the earlier command from an edited version", async () => {
  const live = await page(receipt(bot.threadId));
  await live.act(async () => live.store().dispatch({ type: "connected", value: true }));
  const key = saveCommand("earlier");
  await live.act(async () => live.store().dispatch(sends[0].action));
  expect(live.posts).toEqual([]);
  expect(waiting()[0].send.sending.behind).toBe(key);
  const drafts = await import("@/lib/drafts");
  await live.act(() => drafts.restorePageDrafts(bot.id, bot.threadId, "edited", async () => [{ received: false }]));
  await vi.waitFor(() => expect(live.posts.map(p => p.body.text)).toEqual(["hello"]));
  expect(drafts.storedDraft(sends[0].action.keep.draftId)).toBe("earlier");
});

it("returns a waiting line when the bot is gone even if its command key remains", async () => {
  const live = await page(never);
  const key = saveCommand("earlier");
  await live.act(async () => live.store().dispatch({ type: "connected", value: true }));
  await live.act(async () => live.store().dispatch(sends[0].action));
  expect(waiting()[0].send.sending.behind).toBe(key);
  const back = await page(never, { bots: [] });
  await back.act(async () => back.store().dispatch({ type: "connected", value: true }));
  await vi.waitFor(() => expect(waiting()).toEqual([]));
  expect(back.posts).toEqual([]);
  const { failedComposerSends } = await import("@/lib/drafts");
  expect(failedComposerSends(sends[0].action.keep.draftId)).toMatchObject([{ text: "hello" }]);
});

for (const send of sends) {
  it(`returns a waiting ${send.name} line when the person wrote a newer one before reopening`, async () => {
    const offline = await page(never);
    await offline.act(async () => offline.store().dispatch({ type: "connected", value: true }));
    await offline.act(async () => offline.store().dispatch({ type: "connected", value: false }));
    await offline.act(async () => offline.store().dispatch(send.action));
    expect(waiting()).toHaveLength(1);

    const messages = [{ ...sentRow(send.threadId), sendId: "retyped", at: Date.now() + 1000 }];
    const back = await page(receipt(send.threadId), { bots: [{ ...bot, messages }], groups: [{ ...group, messages }] });
    await back.act(async () => back.store().dispatch({ type: "connected", value: true }));
    await vi.waitFor(() => expect(waiting()).toEqual([]));
    expect(back.posts).toEqual([]);
    const { failedComposerSends } = await import("@/lib/drafts");
    expect(failedComposerSends(send.action.keep.draftId)).toMatchObject([{ sendId: "s1", text: "hello" }]);
  });

  it(`sends a waiting ${send.name} line after a reload when only others wrote meanwhile`, async () => {
    const offline = await page(never);
    await offline.act(async () => offline.store().dispatch({ type: "connected", value: true }));
    await offline.act(async () => offline.store().dispatch({ type: "connected", value: false }));
    await offline.act(async () => offline.store().dispatch(send.action));
    expect(waiting()).toHaveLength(1);

    const at = Date.now() + 1000;
    const messages: Message[] = [
      { ...sentRow(send.threadId), id: "earlier", sendId: "s0" },
      { id: "reply", at, role: "bot", kind: "text", text: "Done." },
      ...(send.name === "room" ? [{ ...sentRow(send.threadId), id: "mate", sendId: undefined, at, author: { kind: "person" as const, id: "p1", name: "Sam" } }] : []),
    ];
    const back = await page(receipt(send.threadId), { bots: [{ ...bot, messages }], groups: [{ ...group, messages }] });
    await back.act(async () => back.store().dispatch({ type: "connected", value: true }));
    await vi.waitFor(() => expect(waiting()).toEqual([]));
    expect(back.posts.map(post => post.body.sendId)).toEqual(["s1"]);
    const { failedComposerSends } = await import("@/lib/drafts");
    expect(failedComposerSends(send.action.keep.draftId)).toEqual([]);
  });

  it(`waits for the link and the earlier ${send.name} receipt across a reload`, async () => {
    const offline = await page(never);
    await offline.act(async () => offline.store().dispatch({ type: "connected", value: true }));
    await offline.act(async () => offline.store().dispatch({ type: "connected", value: false }));
    await offline.act(async () => {
      offline.store().dispatch(send.action);
      offline.store().dispatch({ ...send.action, sendId: "s2", text: "again" });
    });
    expect(offline.posts).toHaveLength(0);
    let answer!: (response: Response) => void;
    const first = new Promise<Response>(resolve => { answer = resolve; });
    const back = await page(post => post.body.sendId === "s1" ? first : receipt(send.threadId)());
    expect(back.store().state.acceptedSends[send.threadId]?.map(row => row.kind)).toEqual(["sends-next", "sends-next"]);
    expect(back.posts).toHaveLength(0);
    await back.act(async () => back.store().dispatch({ type: "connected", value: true }));
    await back.act(async () => back.store().dispatch({ type: "connected", value: false }));
    await back.act(async () => back.store().dispatch({ type: "connected", value: true }));
    expect(back.posts.map(post => post.body.sendId)).toEqual(["s1"]);
    await back.act(async () => answer(await receipt(send.threadId)()));
    await back.settle();
    expect(back.posts.map(post => post.body.sendId)).toEqual(["s1", "s2"]);
    expect(waiting()).toHaveLength(0);
  });

  it(`sends a ${send.name} message again once, with its sendId, when the page died before the PC answered`, async () => {
    const lost = await page(never);
    await lost.act(async () => lost.store().dispatch({ ...send.action, onError: vi.fn() } as never));
    expect(lost.posts).toHaveLength(1);

    const back = await page(receipt(send.threadId));
    await vi.waitFor(() => expect(back.posts).toHaveLength(1));
    expect(back.posts[0]).toMatchObject({ path: send.path, body: { sendId: "s1", text: "hello", threadId: send.threadId } });
    await vi.waitFor(() => expect(waiting()).toEqual([]));

    const later = await page(receipt(send.threadId));
    await later.settle();
    expect(later.posts).toEqual([]);
  });

  it(`does not send a confirmed ${send.name} message again on the next load`, async () => {
    const live = await page(receipt(send.threadId));
    await live.act(async () => live.store().dispatch({ ...send.action, onError: vi.fn() } as never));
    await vi.waitFor(() => expect(waiting()).toEqual([]));

    const next = await page(receipt(send.threadId));
    await next.settle();
    expect(next.posts).toEqual([]);
  });
}

it("puts a lost new chat message in line with its sendId, folder and model, and sends it once", async () => {
  document.documentElement.dataset.winkChat = "new";
  try {
    const lost = await page(never, { bots: [{ ...bot, cwd: "C:/work" }] });
    await lost.act(async () => lost.store().dispatch({ type: "connected", value: true }));
    await lost.act(async () => lost.store().dispatch({ ...sends[0].action, onError: vi.fn() } as never));
    expect(lost.posts).toHaveLength(1);

    const back = await page(receipt(bot.threadId));
    expect(back.store().state.acceptedSends[bot.threadId]?.map(row => row.kind)).toEqual(["sends-next"]);
    expect(back.posts).toEqual([]);
    await back.act(async () => back.store().dispatch({ type: "connected", value: true }));
    await vi.waitFor(() => expect(waiting()).toEqual([]));
    expect(back.posts.map(post => post.body)).toMatchObject([{ sendId: "s1", text: "hello", threadId: bot.threadId,
      waitingFolder: "C:/work", headerSelection: bot.modelSelection }]);

    const later = await page(receipt(bot.threadId));
    await later.act(async () => later.store().dispatch({ type: "connected", value: true }));
    await later.settle();
    expect(later.posts).toEqual([]);
  } finally { delete document.documentElement.dataset.winkChat; }
});

it("does not send again a message that reached the PC before the page died", async () => {
  const lost = await page(never);
  await lost.act(async () => lost.store().dispatch({ ...sends[0].action, onError: vi.fn() } as never));

  const back = await page(receipt(bot.threadId), { bots: [{ ...bot, messages: [sentRow(bot.threadId)] }] });
  await back.settle();
  expect(back.posts).toEqual([]);
  expect(waiting()).toEqual([]);
});

it.each([false, true])("keeps a closed room's held line across two opens (full storage: %s)", async full => {
  const id = "group:g1:t-group";
  const text = "pick apples";
  setRoomHolds(localStorage, id, [{ text, requestText: text, sendId: "s1", threadId: group.threadId, revision: 3, attachments: [] }]);
  if (full) {
    const store = localStorage;
    const limit = store.getItem("omb-room-holds")!.length + "omb-room-holds".length + 20;
    vi.stubGlobal("localStorage", {
      getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store),
      key: store.key.bind(store), get length() { return store.length; },
      setItem(key: string, value: string) {
        let size = key.length + value.length;
        for (let i = 0; i < store.length; i++) {
          const other = store.key(i)!;
          if (other !== key) size += other.length + store.getItem(other)!.length;
        }
        if (size > limit) throw new DOMException("full", "QuotaExceededError");
        store.setItem(key, value);
      },
    });
  }
  for (const first of [true, false]) {
    const live = await page(receipt(group.threadId));
    const drafts = await import("@/lib/drafts");
    expect(live.posts.map(post => post.body.text)).toEqual(first && !full ? [text] : []);
    expect(drafts.storedDraft(id)).toBe(full ? text : "");
    expect(drafts.getRoomHolds(localStorage, id)).toEqual([]);
    expect(drafts.failedComposerSends(id)).toEqual([]);
    expect(drafts.unconfirmedSends()).toEqual([]);
  }
});

it.each(sends)("hands a $name line back when storage has no room for it", async ({ action }) => {
  const live = await page(receipt(action.threadId));
  const store = localStorage;
  vi.stubGlobal("localStorage", { getItem: store.getItem.bind(store), setItem() { throw new DOMException("full", "QuotaExceededError"); } });
  const onError = vi.fn();
  await live.act(async () => live.store().dispatch({ ...action, onError }));
  expect(onError).toHaveBeenCalledOnce();
  expect(live.posts).toEqual([]);
});

it("does not send twice if storage refuses to remove the room hold", async () => {
  const id = "group:g1:t-group";
  setRoomHolds(localStorage, id, [{ text: "hello", requestText: "hello", sendId: "s1", threadId: group.threadId, revision: 1, attachments: [] }]);
  const { takeClosedRoomHold } = await import("@/lib/drafts");
  const store = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), setItem() { throw new Error("blocked"); },
  });
  expect(takeClosedRoomHold(id)).toBeUndefined();
  vi.unstubAllGlobals();
  const next = await page(receipt(group.threadId));
  expect(next.posts.map(post => post.body.sendId)).toEqual(["s1"]);
});

it("sends a closed room's held line once on load, so a refusal leaves one copy to recover", async () => {
  const draftId = "group:g1:t-group";
  localStorage.setItem("omb-room-holds", JSON.stringify({ [draftId]: [{ text: "hello", requestText: "hello", sendId: "s1", threadId: "t-group", revision: 0, attachments: [] }] }));

  const refused = await page(async () => Response.json({ error: "no" }, { status: 400 }));
  await vi.waitFor(() => expect(waiting()).toEqual([]));
  await refused.settle();
  expect(refused.posts).toHaveLength(1);
  const { failedComposerSends, restoredSendId } = await import("@/lib/drafts");
  expect(failedComposerSends(draftId)).toEqual([]);
  expect(restoredSendId(draftId)).toBe("s1");
});

it("keeps the message as a failed send when sending it again is refused", async () => {
  const lost = await page(never);
  await lost.act(async () => lost.store().dispatch({ ...sends[0].action, onError: vi.fn() } as never));

  await page(async () => Response.json({ error: "no" }, { status: 400 }));
  await vi.waitFor(() => expect(waiting()).toEqual([]));
  const { failedComposerSends } = await import("@/lib/drafts");
  expect(failedComposerSends("bot:b1:t-bot")).toMatchObject([{ sendId: "s1", text: "hello", requestText: "hello", threadId: "t-bot" }]);
});
