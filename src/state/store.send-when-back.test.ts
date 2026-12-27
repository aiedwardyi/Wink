// @vitest-environment happy-dom
// A line typed while the link to the PC is down waits in the chat and goes out by itself, once, in order.
// Each page() below is a fresh page load: new modules, same localStorage.
import { afterEach, expect, it, vi } from "vitest";

import { openWindowLocks, removeWindowLocks } from "@/lib/testing/window-locks";
import { auditPrompt } from "../../shared/github-prompt";
import { SAME_BOT_SEND_PREFIX } from "../../shared/live-call";
import type { MapPrs } from "../../shared/map-flow";
import type { Action } from "./store-types";
import type { Bot, Group, Message } from "./store";

const bot: Bot = { id: "b1", threadId: "t-bot", name: "Bot", title: "", description: "", notifications: false, color: "blue", unread: false, busy: false, messages: [], modelSelection: { instanceId: "inst", model: "m" } };
const other: Bot = { ...bot, id: "b2", threadId: "t-other", name: "Other" };
const group: Group = { id: "g1", threadId: "t-group", name: "Room", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [] };

type Extra = { groupId?: string; botId?: string; keep?: Extract<Action, { type: "send" }>["keep"] };
type Post = { path: string; body: { sendId: string; text: string }; signal?: AbortSignal | null };
type Answer = (post: Post) => Promise<Response>;
type Source = { onopen: (() => void) | null; onerror: (() => void) | null; onmessage: ((event: { data: string; lastEventId: string }) => void) | null };
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  removeWindowLocks();
});

const threadOf = (path: string) => (path.includes("/groups/") ? "t-group" : path.includes("b2") ? "t-other" : "t-bot");
const row = (post: Post): Message => ({ id: "m-" + post.body.sendId, at: 1, role: "user", kind: "text", text: post.body.text, sendId: post.body.sendId });
/** A PC that keeps one line per sendId, as the real server does. */
function pc() {
  const kept = new Map<string, Message>();
  const answer: Answer = async (post) => {
    const id = post.body.sendId;
    if (!kept.has(id)) kept.set(id, row(post));
    return Response.json({ ok: true, threadId: threadOf(post.path), message: kept.get(id) });
  };
  return { kept, answer };
}
const lost: Answer = async () => { throw new TypeError("Failed to fetch"); };

async function page(first: Answer, { online = true, prs }: { online?: boolean; prs?: MapPrs } = {}) {
  const closeLocks = openWindowLocks();
  vi.resetModules();
  const [{ act, createElement }, { createRoot }, { StoreProvider, useStore }] = await Promise.all([import("react"), import("react-dom/client"), import("./store")]);
  let source: Source | null = null;
  const opened = (next: Source) => { source = next; };
  class FakeEventSource {
    onopen = null; onerror = null; onmessage = null;
    close = () => { if (source === this) source = null; };
    constructor() { opened(this); }
  }
  let answer = first;
  const posts: Post[] = [];
  const uploads: string[] = [];
  const net = { uploads: true, link: true, signedIn: true };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (!net.signedIn) return Response.json({ error: "unauthorized", code: "SIGNED_OUT" }, { status: 401 });
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot, other], groups: [group], computerControl: {} });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      const post = { path, body: JSON.parse(String(init.body)), signal: init.signal };
      posts.push(post);
      return answer(post);
    }
    if (path === "/api/attachments") {
      if (!net.uploads) throw new TypeError("Failed to fetch");
      uploads.push(path);
      return Response.json({ path: "C:/pc/photo-" + uploads.length + ".png", mime: "image/png", bytes: 3 });
    }
    if (/^\/api\/threads\/[\w-]+\/messages\?/.test(path)) {
      if (!net.link) throw new TypeError("Failed to fetch");
      return Response.json({ messages: [] });
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  const Probe = () => { store = useStore(); return null; };
  const list = prs && createElement((await import("@/components/CodePrs")).PrPage, { list: { shown: prs, confirmed: prs }, chat: { botId: "b1", threadId: "t-bot", botName: "Bot", phone: false }, onRetry: () => {} });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe), list)));
  const close = async () => { await act(async () => root.unmount()); host.remove(); closeLocks(); };
  closers.push(close);
  const settle = () => act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); });
  const hello = (resumed: boolean) => source!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed, cursor: "c1" }), lastEventId: "" });
  // the live stream retries on its own clock
  const retried = () => vi.waitFor(() => expect(source).toBeTruthy(), { timeout: 3000 });
  const back = async (next?: Answer) => {
    if (next) answer = next;
    net.link = true;
    await retried();
    await act(async () => { source!.onopen!(); hello(Boolean(store.state.hydrated)); });
    await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
    await settle();
  };
  const drop = async (next: Answer = lost) => { answer = next; net.link = false; await retried(); await act(async () => source!.onerror!()); await settle(); };
  if (online) await back();
  const send = async (id: string, extra: Extra = {}) => {
    const onError = vi.fn();
    const { groupId, botId = "b1" } = extra;
    const threadId = groupId ? "t-group" : botId === "b2" ? "t-other" : "t-bot";
    const line = { threadId, text: id, sendId: id, onError, keep: extra.keep ?? { draftId: groupId ? `group:${groupId}:${threadId}` : `bot:${botId}:${threadId}`, text: id } };
    const action: Action = groupId ? { type: "sendGroup", groupId, ...line } : { type: "send", botId, ...line };
    await act(async () => store.dispatch(action));
    await settle();
    return onError;
  };
  const rows = (threadId = "t-bot") => (store.state.acceptedSends[threadId] ?? []).filter((entry) => entry.waiting).map((entry) => entry.sendId);
  return { store: () => store, posts, uploads, net, act, settle, send, back, drop, close, rows, ids: () => posts.map((post) => post.body.sendId) };
}
const stored = () => {
  const chats: Record<string, { sendId: string; sending?: object }[]> = JSON.parse(localStorage.getItem("omb-failed-sends") ?? "{}");
  return Object.values(chats).flat();
};

it("Audit in the pull request list, pressed while the link is down, waits and goes out once by itself", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const url = "https://github.com/harbor/shop";
  const live = await page(pc().answer, { prs: { repo: "shop", url, total: 1, branches: 1, rows: [{ number: 12, title: "Fix sails", by: "ada", last: Date.now() }] } });
  await live.drop();
  await live.act(async () => document.querySelector<HTMLElement>(".pr-audit")!.click());
  await live.settle();
  const server = pc();
  await live.back(server.answer);
  await live.settle();
  expect([...server.kept.values()].map((message) => message.text)).toEqual([auditPrompt("Audit this pull request", { number: 12, title: "Fix sails", url: url + "/pull/12" })]);
  expect(live.rows()).toEqual([]);
  expect(stored()).toEqual([]);
});

const chats = [{ name: "bot chat", threadId: "t-bot", extra: {} }, { name: "group", threadId: "t-group", extra: { groupId: "g1" } }] as const;

for (const { name, threadId, extra } of chats) {
  it(`${name}: lines typed while the link is down wait, then go out once and in order`, async () => {
    const live = await page(pc().answer);
    await live.drop();
    const failed = [await live.send("one", extra), await live.send("two", extra), await live.send("three", extra)];
    expect(live.posts).toEqual([]);
    expect(live.rows(threadId)).toEqual(["one", "two", "three"]);
    expect(live.store().state.bots[0]!.busy).toBe(false);

    const answers: (() => void)[] = [];
    const server = pc();
    await live.back((post) => new Promise((resolve) => answers.push(() => resolve(server.answer(post)))));
    expect(live.ids()).toEqual(["one"]);
    for (const n of [1, 2, 3]) {
      await vi.waitFor(() => expect(answers).toHaveLength(n));
      await live.act(async () => answers[n - 1]!());
      await live.settle();
    }
    expect(live.ids()).toEqual(["one", "two", "three"]);
    expect([...server.kept.keys()]).toEqual(["one", "two", "three"]);
    expect(live.rows(threadId)).toEqual([]);
    expect(stored()).toEqual([]);
    for (const onError of failed) expect(onError).not.toHaveBeenCalled();
  });

  it(`${name}: a reload while the link is down keeps the waiting lines and their order`, async () => {
    const live = await page(pc().answer);
    await live.drop();
    await live.send("one", extra);
    await live.send("two", extra);
    await live.close();
    const server = pc();
    const next = await page(lost, { online: false });
    expect(next.rows(threadId)).toEqual(["one", "two"]);
    expect(next.posts).toEqual([]);
    await next.back(server.answer);
    expect(next.ids()).toEqual(["one", "two"]);
    expect(stored()).toEqual([]);
    await next.close();
    expect((await page(server.answer)).posts).toEqual([]);
  });

  it(`${name}: a waiting line outlives a sign-out in another window, and goes out once`, async () => {
    const reload = vi.spyOn(location, "reload").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "setItem");
    const live = await page(pc().answer);
    (await import("@/lib/sign-in-stamp")).guardStorage();
    await live.drop();
    await live.send("one", extra);
    localStorage.clear();
    const server = pc();
    await live.back(server.answer);
    await live.drop();
    await live.back(server.answer);
    expect(reload).not.toHaveBeenCalled();
    expect(live.ids()).toEqual(["one"]);
    expect(live.rows(threadId)).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it(`${name}: a line the PC took but whose answer got lost is not a second line`, async () => {
    const server = pc();
    const live = await page(async (post) => { await server.answer(post); live.net.link = false; throw new TypeError("Failed to fetch"); });
    const onError = await live.send("one", extra);
    expect(live.rows(threadId)).toEqual(["one"]);
    await live.back(server.answer);
    expect(new Set(live.ids())).toEqual(new Set(["one"]));
    expect(new Set(live.posts.map((post) => post.body.text)).size).toBe(1);
    expect(server.kept.size).toBe(1);
    expect(live.rows(threadId)).toEqual([]);
    expect(stored()).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it(`${name}: the link comes back while the first try is still running`, async () => {
    const server = pc();
    const live = await page((post) => new Promise((_, reject) => {
      void server.answer(post);
      post.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const onError = await live.send("one", extra);
    expect(live.rows(threadId)).toEqual([]);
    await live.drop();
    expect(live.rows(threadId)).toEqual(["one"]);
    await live.send("two", extra);
    await live.back(server.answer);
    expect(live.ids()).toEqual(["one", "one", "two"]);
    expect([...server.kept.keys()]).toEqual(["one", "two"]);
    expect(live.rows(threadId)).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it(`${name}: a waiting line taken back is never sent`, async () => {
    const live = await page(pc().answer);
    await live.drop();
    await live.send("one", extra);
    await live.send("two", extra);
    await live.act(async () => live.store().dispatch({ type: "cancelWaiting", threadId, sendId: "one" }));
    expect(live.rows(threadId)).toEqual(["two"]);
    await live.back(pc().answer);
    expect(live.ids()).toEqual(["two"]);
  });

  it(`${name}: a line the PC refuses once it is back is Not sent, and the next one still goes`, async () => {
    const live = await page(pc().answer);
    await live.drop();
    const [refused, fine] = [await live.send("one", extra), await live.send("two", extra)];
    const server = pc();
    await live.back(async (post) => (post.body.sendId === "one" ? Response.json({ error: "no" }, { status: 400 }) : server.answer(post)));
    expect(live.ids()).toEqual(["one", "two"]);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(fine).not.toHaveBeenCalled();
    expect(live.rows(threadId)).toEqual([]);
  });
}

it.each([false, true])("a choice typed while the link is down answers the list that was on screen, whatever came since (after a reload: %s)", async (reload) => {
  const list = (id: string, botId: string, at: number, text: string): Message => ({ id, at, role: "bot", kind: "text", from: { botId, name: botId, color: "blue" }, text });
  const seen = list("list-1", "b1", 100, "Which picture?\n\n1. Round\n2. Square");
  group.messages = [seen];
  let live = await page(pc().answer);
  await live.drop();
  await live.send("Round", { groupId: "g1" });
  await live.send("Square", { groupId: "g1" });
  if (reload) await live.close();
  group.messages = [seen, list("list-2", "b2", 101, "Which table?\n\n1. Round\n2. Oval")];
  if (reload) live = await page(lost, { online: false });
  await live.back(pc().answer);
  await vi.waitFor(() => expect(live.ids()).toEqual(["Round", "Square"]));
  group.messages = [];
  expect(live.posts[0]!.body).toMatchObject({ text: "Round", replyToId: seen.id, answered: "Round" });
  // the list was answered by then
  expect(live.posts[1]!.body).not.toHaveProperty("answered");
});

it("a line typed behind waiting ones waits its turn, and another chat does not", async () => {
  const live = await page(pc().answer);
  await live.drop();
  await live.send("one");
  let answer!: () => void;
  const server = pc();
  await live.back((post) => (post.body.sendId === "one" ? new Promise((resolve) => (answer = () => resolve(server.answer(post)))) : server.answer(post)));
  await live.send("two");
  await live.send("elsewhere", { botId: "b2" });
  expect(live.ids()).toEqual(["one", "elsewhere"]);
  await live.act(async () => answer());
  await live.settle();
  expect(live.ids()).toEqual(["one", "elsewhere", "two"]);
});

const [blue, red] = [SAME_BOT_SEND_PREFIX + "blue", SAME_BOT_SEND_PREFIX + "red"];

it("a request of a call waits for the one before it, also over a reload, and a typed line does not", async () => {
  const live = await page(() => new Promise(() => {}));
  await live.send(blue);
  await live.send("typed");
  await live.send(red);
  expect(live.ids()).toEqual([blue, "typed"]);
  expect(live.rows()).toEqual([red]);
  await live.close();
  const server = pc();
  const next = await page(server.answer);
  expect(next.ids()).toEqual([blue, "typed", red]);
  expect(stored()).toEqual([]);
});

it("a request of a call the PC refuses is Not sent for good, and the one after it still goes", async () => {
  let refuse!: () => void;
  const server = pc();
  const live = await page((post) => (post.body.sendId === blue ? new Promise((resolve) => (refuse = () => resolve(Response.json({ error: "no" }, { status: 400 })))) : server.answer(post)));
  const [refused, fine] = [await live.send(blue), await live.send(red)];
  expect(live.ids()).toEqual([blue]);
  await live.act(async () => refuse());
  await live.settle();
  expect(live.ids()).toEqual([blue, red]);
  expect(refused).toHaveBeenCalledTimes(1);
  expect(fine).not.toHaveBeenCalled();
  await live.close();
  expect((await page(server.answer)).posts).toEqual([]);
});

it.each([["typed", ""], ["said on a call", SAME_BOT_SEND_PREFIX]])("lines %s that wait when this browser is signed out from elsewhere go out once and in order after the next sign-in", async (_how, prefix) => {
  const replace = vi.fn();
  vi.stubGlobal("location", Object.assign(new URL("https://aaaaaaaaaaaaaaaa.app.getwink.dev/"), { replace }));
  vi.spyOn(Storage.prototype, "setItem");
  const live = await page(pc().answer);
  (await import("@/lib/sign-in-stamp")).guardStorage();
  await live.drop();
  const failed = [await live.send(prefix + "one"), await live.send(prefix + "two")];
  live.net.signedIn = false;
  await live.drop();
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/pair"));
  await live.close();
  expect(live.posts).toEqual([]);
  for (const onError of failed) expect(onError).not.toHaveBeenCalled();
  const server = pc();
  const next = await page(server.answer);
  expect(next.ids()).toEqual([prefix + "one", prefix + "two"]);
  expect(stored()).toEqual([]);
});

it("a second window shows and sends nothing of the first one's waiting lines, and one taken back stays back", async () => {
  const first = await page(pc().answer);
  await first.drop();
  await first.send("one");
  await first.send("two");
  const server = pc();
  const second = await page(lost, { online: false });
  expect(second.rows()).toEqual([]);
  await first.act(async () => first.store().dispatch({ type: "cancelWaiting", threadId: "t-bot", sendId: "two" }));
  await second.back(server.answer);
  expect(second.posts).toEqual([]);
  await first.back(server.answer);
  expect([...server.kept.keys()]).toEqual(["one"]);
  expect(first.rows()).toEqual([]);
  expect(second.rows()).toEqual([]);
});

it("a second window keeps no hold on a line the first one finished", async () => {
  let answered = () => {};
  const server = pc();
  const first = await page(async (post) => { await new Promise<void>((resolve) => { answered = resolve; }); return server.answer(post); });
  await first.send("one");
  const second = await page(server.answer);
  answered();
  await first.settle();
  await second.settle();
  expect([stored(), second.posts]).toEqual([[], []]);
  openWindowLocks();
  expect(await new Promise((resolve) => void navigator.locks.request("wink-line:one", { ifAvailable: true }, (lock) => resolve(Boolean(lock))))).toBe(true);
});

it("a waiting picture is uploaded once the link is back, and its message goes once with one text", async () => {
  const live = await page(pc().answer);
  await live.drop();
  live.net.uploads = false;
  const { uploadAttachment } = await import("@/lib/composer-attachments");
  const { queueUpload } = await import("@/lib/big-upload");
  const file = new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" });
  const chip = { ...uploadAttachment(file), picture: "image" as const };
  queueUpload(chip.id, file, undefined, undefined, false, async () => { throw new TypeError("Failed to fetch"); });
  await live.settle();
  const onError = await live.send("look", { keep: { draftId: "bot:b1:t-bot", text: "look", attachments: [chip] } });
  await live.send("after it");
  expect(live.posts).toEqual([]);
  live.net.uploads = true;
  const server = pc();
  await live.back(async (post) => { await server.answer(post); live.net.link = false; throw new TypeError("Failed to fetch"); });
  await vi.waitFor(() => expect(live.posts.length).toBeGreaterThan(0));
  await live.settle();
  await live.back(server.answer);
  await vi.waitFor(() => expect(live.ids().at(-1)).toBe("after it"));
  const look = live.posts.filter((post) => post.body.sendId === "look");
  expect(look.length).toBeGreaterThan(1);
  for (const post of look) expect(post.body.text).toBe('look\n\n<attached-image path="C:/pc/photo-1.png" />');
  expect(live.uploads).toHaveLength(1);
  expect([...server.kept.keys()]).toEqual(["look", "after it"]);
  expect(onError).not.toHaveBeenCalled();
});
