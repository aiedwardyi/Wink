// @vitest-environment happy-dom
// A phone can throw a page away while its send is still on the way to the PC.
// Each page() below is a fresh page load: new modules, same localStorage.
import { afterEach, expect, it, vi } from "vitest";

import { setRoomHolds } from "@/lib/drafts";
import { SNAPSHOT_CACHE_KEY } from "./snapshot-cache";
import type { Bot, Group, Message } from "./store";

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
  vi.useRealTimers();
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
    if (init?.method === "POST" && (path.endsWith("/messages") || path.endsWith("/send"))) {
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
const waiting = () => {
  const all = JSON.parse(localStorage.getItem("omb-failed-sends") ?? "{}") as Record<string, { sending?: unknown }[]>;
  return Object.values(all).flat().filter((send) => send.sending);
};

it.each([true, false])("settles a guest message after a reload with its original send id (accepted %s)", async (accepted) => {
  const draftId = "joined:r9";
  const threadId = "/api/joined/rooms/r9";
  const text = "@Mina answer";
  const send = { sendId: "guest-send-123456", text, replyToId: "e1", mentionIds: ["p2"] };
  localStorage.setItem("omb-failed-sends", JSON.stringify({ [draftId]: [{
    ...send, id: "held", threadId, requestText: text, sending: { room: { chipIds: [], fileIds: [] } },
  }] }));
  const back = await page(async () => Response.json({}, { status: accepted ? 200 : 503 }));
  expect(back.posts).toEqual([{ path: threadId + "/send", body: send }]);
  expect(waiting()).toEqual([]);
  const later = await page(never);
  const drafts = await import("@/lib/drafts");
  expect(later.posts).toEqual([]);
  expect(drafts.storedDraft(draftId)).toBe(accepted ? "" : text);
  expect(drafts.replyDraft(threadId)).toBe(accepted ? undefined : "e1");
  expect(drafts.mentionPicks(draftId)).toEqual(accepted ? undefined : ["p2"]);
  expect(drafts.restoredSendId(draftId)).toBe(accepted ? undefined : send.sendId);
});

it.each([false, true])("never posts a guest message without its file on reload (uploaded %s)", async (uploaded) => {
  const id = "joined:r9";
  const fileIds = uploaded ? ["file"] : undefined;
  localStorage.setItem("omb-failed-sends", JSON.stringify({ [id]: [{
    id: "held", threadId: "/api/joined/rooms/r9", text: "notes", requestText: "notes",
    sendId: "guest-send-123456", sending: { room: { chipIds: ["chip"], fileIds } },
  }] }));
  const back = await page(async () => Response.json({}));
  expect(back.posts.map((post) => post.body.fileIds)).toEqual(uploaded ? [fileIds] : []);
  expect((await import("@/lib/drafts")).storedDraft(id)).toBe(uploaded ? "" : "notes");
  expect(waiting()).toEqual([]);
});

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

const attached = [{ path: "/pc/Downloads/page.html", name: "page.html" }];

for (const send of sends) {
  it(`sends a ${send.name} message again once, with its sendId, when the page died before the PC answered`, async () => {
    const lost = await page(never);
    await lost.act(async () => lost.store().dispatch({ ...send.action, keep: { ...send.action.keep, pasted: [[1, 4]], attached }, onError: vi.fn() } as never));
    expect(lost.posts).toHaveLength(1);

    const back = await page(receipt(send.threadId));
    await vi.waitFor(() => expect(back.posts).toHaveLength(1));
    expect(back.posts[0]).toMatchObject({ path: send.path, body: { sendId: "s1", text: "hello", threadId: send.threadId, pasted: [[1, 4]] } });
    if (send.name === "room") expect(back.posts[0]!.body.attached).toEqual(attached);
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

it("sends a long answer once with its question", async () => {
  const live = await page(receipt(bot.threadId));
  const text = "잎".repeat(180_000);
  await live.act(async () => live.store().dispatch({ ...sends[0].action, text, cardId: "asked", onError: vi.fn() } as never));
  await vi.waitFor(() => expect(live.posts).toHaveLength(1));
  const { body } = live.posts[0]!;
  expect(body.cardId).toBe("asked");
  expect(body.text === text).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThan(541_000);
});

it.each(["", "older"])("keeps the question shown at send time through a reload: %j", async shownQuestion => {
  const lost = await page(never);
  const { action } = sends[0];
  await lost.act(async () => lost.store().dispatch({ ...action, keep: { ...action.keep, shownQuestion }, onError: vi.fn() } as never));
  const back = await page(receipt(bot.threadId));
  await vi.waitFor(() => expect(back.posts).toHaveLength(1));
  expect(back.posts[0]!.body).toMatchObject({ sendId: "s1", shownQuestion });
});

it("sends a line written between the steps of a chat save once after a reload, with the question it was shown", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let idle!: IdleRequestCallback;
  vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => { idle = run; return 1; });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  const saved = () => localStorage.getItem(SNAPSHOT_CACHE_KEY);
  const lost = await page(never);
  await lost.act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  idle({ didTimeout: false, timeRemaining: () => 0 });
  const { action } = sends[0];
  await lost.act(async () => lost.store().dispatch({ ...action, keep: { ...action.keep, shownQuestion: "older" }, onError: vi.fn() } as never));
  expect(saved()).toBeNull();
  idle({ didTimeout: false, timeRemaining: () => 20 });
  expect(JSON.parse(saved()!).bots).toHaveLength(1);
  const back = await page(receipt(bot.threadId));
  await vi.waitFor(() => expect(back.posts).toHaveLength(1));
  expect(back.posts[0]!.body).toMatchObject({ sendId: "s1", text: "hello", shownQuestion: "older" });
  await vi.waitFor(() => expect(waiting()).toEqual([]));
});

it("still answers its question when the page died before the PC answered", async () => {
  const lost = await page(never);
  await lost.act(async () => lost.store().dispatch({ ...sends[0].action, cardId: "asked", onError: vi.fn() } as never));
  const back = await page(receipt(bot.threadId));
  await vi.waitFor(() => expect(back.posts).toHaveLength(1));
  expect(back.posts[0]!.body).toMatchObject({ sendId: "s1", cardId: "asked", answered: "hello" });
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
  setRoomHolds(localStorage, id, [{ text, requestText: text, sendId: "s1", threadId: group.threadId, revision: 3, attachments: [{ kind: "file", id: "f1", ...attached[0]!, size: 4 }] }]);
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
    expect(live.posts.map(post => post.body.attached)).toEqual(first && !full ? [attached] : []);
    expect(drafts.storedDraft(id)).toBe(full ? text : "");
    expect(drafts.getRoomHolds(localStorage, id)).toEqual([]);
    expect(drafts.failedComposerSends(id)).toEqual([]);
    expect(drafts.unconfirmedSends()).toEqual([]);
  }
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
