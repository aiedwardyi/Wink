// @vitest-environment happy-dom
// A line typed while the link to the PC is down waits in the chat and goes out by itself, once, in order.
// Each page() below is a fresh page load: new modules, same localStorage.
import { BroadcastChannel } from "node:worker_threads";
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

async function page(first: Answer, { online = true, prs, wire, locks = true, save }: { online?: boolean; prs?: MapPrs; wire?: string[]; locks?: boolean; save?: Promise<void> } = {}) {
  const closeLocks = locks ? openWindowLocks() : () => {};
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
    if (wire && init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      wire.push(patch.name ?? patch.description ?? patch.defaultResponder?.botId ?? patch.modelSelection?.model);
      await save;
      return Response.json(path === "/api/groups/g1" ? { group: { ...group, ...patch } } : { bot: { ...bot, ...patch } });
    }
    if (path.endsWith("/interrupt")) return Response.json({ ok: true, stopped: true });
    if (wire && path.endsWith("/edit")) {
      wire.push(JSON.parse(String(init?.body)).text);
      return Response.json({ ok: true });
    }
    if (init?.method === "POST" && path.endsWith("/messages")) {
      const post = { path, body: JSON.parse(String(init.body)), signal: init.signal };
      wire?.push(post.body.sendId);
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
  const dispatch = (action: Action) => act(async () => store.dispatch(action));
  return { store: () => store, posts, uploads, net, act, settle, dispatch, send, back, drop, close, rows, ids: () => posts.map((post) => post.body.sendId) };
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
  it.each([true, false])(`${name}: a phone waits for the link even before the stream notices (locks %s)`, async locks => {
    vi.stubGlobal("location", new URL("https://phone.example/"));
    const live = await page(pc().answer, { locks });
    await live.act(async () => void window.dispatchEvent(new Event("offline")));
    await live.send("one", extra);
    expect(live.posts).toEqual([]);
    expect(live.rows(threadId)).toEqual(["one"]);
    await live.act(async () => void window.dispatchEvent(new Event("online")));
    await live.back();
    expect(live.ids()).toEqual(["one"]);
    expect(live.rows(threadId)).toEqual([]);
    expect(stored()).toEqual([]);
  });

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

  it(`${name}: a refused line goes from waiting to Not sent without disappearing between writes`, async () => {
    const first = await page(pc().answer);
    await first.drop();
    await first.send("one", extra);
    await first.close();
    const store = localStorage;
    const writes = vi.fn((key: string, text: string) => store.setItem(key, text));
    vi.stubGlobal("localStorage", { getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store), clear: store.clear.bind(store), setItem: writes });
    await page(async () => Response.json({ error: "Task changed" }, { status: 409 }));
    const copies = writes.mock.calls.flatMap(([key, text]) => key === "omb-failed-sends" ? [Object.values(JSON.parse(text)).flat()] : []);
    expect(stored()).toEqual([expect.objectContaining({ sendId: "one" })]);
    expect(stored()[0]!.sending).toBeUndefined();
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) expect(copy).toEqual([expect.objectContaining({ sendId: "one" })]);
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

  it(`${name}: a line on its way when the phone moves from Wi-Fi to mobile data goes again over the new link`, async () => {
    const network = Object.assign(new EventTarget(), { type: "wifi" });
    vi.stubGlobal("location", new URL("https://phone.example/"));
    Object.defineProperty(navigator, "connection", { configurable: true, value: network });
    closers.push(async () => void Reflect.deleteProperty(navigator, "connection"));
    const live = await page((post) => new Promise((_, reject) => {
      post.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const onError = await live.send("one", extra);
    network.type = "cellular";
    await live.act(async () => void network.dispatchEvent(new Event("change")));
    const server = pc();
    await live.back(server.answer);
    expect(new Set(live.ids())).toEqual(new Set(["one"]));
    expect([...server.kept.keys()]).toEqual(["one"]);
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

const rename = (name: string): Action => ({ type: "patchGroup", groupId: group.id, patch: { name } });
const pick: Action = { type: "patchGroup", groupId: group.id, patch: { defaultResponder: { kind: "member", botId: "b1" } } };
const rewrite = { type: "editMessage", botId: bot.id, messageId: "earlier", text: "edit" } as const;
const changes = () => ["omb-waiting-changes", "omb-waiting-changes-edits"].flatMap((key) => Object.keys(JSON.parse(localStorage.getItem(key) ?? "{}")));

it("a phone without locks keeps a rename before its line when the stream misses the outage", async () => {
  vi.stubGlobal("location", new URL("https://phone.example/"));
  const wire: string[] = [];
  const live = await page(pc().answer, { wire, locks: false });
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await live.act(async () => void window.dispatchEvent(new Event("offline")));
  await live.dispatch(rename("new"));
  await live.send("line", { groupId: group.id });
  expect(wire).toEqual([]);
  online.mockReturnValue(true);
  await live.act(async () => void window.dispatchEvent(new Event("online")));
  await live.back();
  expect(wire).toEqual(["new", "line"]);
  expect([stored(), changes()]).toEqual([[], []]);
});

it.each(["after", "before"] as const)("keeps a rename made %s a group line and a later pick in place across a lost link", async (when) => {
  const wire: string[] = [];
  const server = pc();
  const live = await page(server.answer, { wire });
  await live.drop();
  if (when === "before") await live.dispatch(rename("new"));
  await live.send("line", { groupId: group.id });
  if (when === "after") await live.dispatch(rename("new"));
  await live.dispatch(pick);
  expect(wire).toEqual([]);
  await live.back(server.answer);
  expect(wire).toEqual(when === "after" ? ["line", "new", "b1"] : ["new", "line", "b1"]);
  expect([stored(), changes()]).toEqual([[], []]);
});

it("refuses Edit and Regenerate on the spot when disconnected, including a second press", async () => {
  const wire: string[] = [];
  const live = await page(pc().answer, { wire });
  await live.drop();
  const settled = vi.fn();
  for (const text of ["edit", "corrected"]) await live.dispatch({ ...rewrite, text, onSettled: settled });
  for (let i = 0; i < 3; i++) await live.dispatch(rewrite);
  expect(settled.mock.calls.map(([error]) => error?.message)).toEqual([live.store().state.error, live.store().state.error]);
  expect(live.store().state.error).toBeTruthy();
  expect(changes()).toEqual([]);
  await live.back();
  expect(wire).toEqual([]);
});

it("refuses an edit in the cached chat before its first connection", async () => {
  const wire: string[] = [];
  const live = await page(pc().answer, { online: false, wire });
  const settled = vi.fn();
  await live.dispatch({ ...rewrite, onSettled: settled });
  await live.back();
  expect(wire).toEqual([]);
  expect(settled).toHaveBeenCalledWith(expect.any(Error));
});

it("ignores a correction left by an older page", async () => {
  const wire: string[] = [];
  localStorage.setItem("omb-waiting-changes-edits", JSON.stringify({ old: { action: rewrite, was: {}, threadId: bot.threadId, behind: [] } }));
  await page(pc().answer, { wire });
  expect(wire).toEqual([]);
});

it.each(["answer", "refusal", "take back", "closed window"] as const)("never replays an offline correction after %s", async (end) => {
  const wire: string[] = [];
  const answer = end === "refusal" ? async () => Response.json({ error: "refused" }, { status: 400 }) : pc().answer;
  const live = await page(answer, { wire });
  await live.drop();
  await live.send("line");
  await live.dispatch(rewrite);
  await live.send("next");
  expect(wire).toEqual([]);
  if (end === "take back") await live.dispatch({ type: "cancelWaiting", threadId: bot.threadId, sendId: "line" });
  if (end === "closed window") {
    await live.close();
    await page(answer, { wire });
  } else await live.back(answer);
  expect(wire).toEqual(end === "take back" ? ["next"] : ["line", "next"]);
  expect(changes()).toEqual([]);
});

const storageChanged = () => void window.dispatchEvent(new StorageEvent("storage", { key: "omb-failed-sends" }));

it("keeps two live corrections in order when the tab with the later one hears a receipt first", async () => {
  const wire: string[] = [];
  const server = pc();
  let release!: () => void;
  const first = await page(async (post) => {
    await new Promise<void>((resolve) => { release = resolve; });
    return server.answer(post);
  }, { wire });
  await first.send("one");
  const second = await page(server.answer, { wire });
  await second.dispatch(rewrite);
  await first.dispatch({ ...rewrite, text: "latest" });
  expect(changes()).toEqual([]);
  await first.act(async () => release());
  await second.act(async () => storageChanged());
  expect(wire).toEqual(["one", "edit", "latest"]);
});

it("takes back a line waiting for its own window's rename without asking the PC", async () => {
  const wire: string[] = [];
  let release!: () => void;
  const live = await page(pc().answer, { wire, save: new Promise<void>((resolve) => { release = resolve; }) });
  await live.dispatch({ type: "updateBot", botId: bot.id, patch: { name: "Slow" } });
  await live.send("pending");
  await live.dispatch({ type: "cancelQueued", botId: bot.id, threadId: bot.threadId, queueId: "pending" });
  const remaining = stored();
  await live.act(async () => release());
  expect(remaining).toEqual([]);
  expect(wire).toEqual(["Slow"]);
  expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
});

it.each(["same tab", "third tab", "Cancel", "owner", "group"] as const)("takes back a line behind a slow rename before it answers (%s)", async (where) => {
  const wire: string[] = [];
  const server = pc();
  let answer!: () => void;
  const first = await page(server.answer, { wire, save: new Promise<void>((resolve) => { answer = resolve; }) });
  const room = where === "group";
  const threadId = room ? group.threadId : bot.threadId;
  await first.dispatch(room ? rename("Slow") : { type: "updateBot", botId: bot.id, patch: { name: "Slow" } });
  await vi.waitFor(() => expect(wire).toEqual(["Slow"]));
  const second = await page(server.answer, { wire });
  const stop = where === "third tab" || where === "Cancel" ? await page(server.answer, { wire }) : second;
  const sender = where === "owner" ? first : second;
  await sender.send("Held", { groupId: room ? group.id : undefined });
  expect(stored().map((send) => send.sendId)).toEqual(["Held"]);
  if (where === "Cancel") await stop.dispatch({ type: "cancelWaiting", threadId, sendId: "Held" });
  else await stop.dispatch(room ? { type: "interruptGroup", groupId: group.id } : { type: "interrupt", botId: bot.id });
  const remaining = stored();
  await first.act(async () => answer());
  await sender.act(async () => storageChanged());
  expect(wire).toEqual(["Slow"]);
  expect(remaining).toEqual([]);
  expect(sender.rows(threadId)).toEqual([]);
  expect((await import("@/lib/drafts")).storedDraft(room ? "group:g1:t-group" : "bot:b1:t-bot")).toBe(where === "Cancel" ? "" : "Held");
});

it.each(["here", "another tab"])("Stop reaches the PC before a delayed Sends next from %s", async (where) => {
  let finish!: (receipt: Response) => void;
  const posting = new Promise<Response>((resolve) => { finish = resolve; });
  const sender = await page(() => posting);
  const stop = where === "here" ? sender : await page(() => posting);
  await sender.dispatch({ type: "botPatched", bot: { ...bot, busy: true, activity: "working" } });
  await sender.send("delayed-sends-next");
  expect(stop.ids()).toEqual(["delayed-sends-next"]);
  await stop.dispatch({ type: "interrupt", botId: bot.id });
  const deletes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE").map(([path]) => path);
  await sender.act(async () => finish(Response.json({ cancelled: true, threadId: bot.threadId })));
  expect(deletes).toEqual(["/api/bots/b1/queue/delayed-sends-next?stop=1"]);
  expect((await import("@/lib/drafts")).storedDraft("bot:b1:t-bot")).toBe("delayed-sends-next");
});

it("Stop in a third tab takes back an edit waiting for the first one's rename", async () => {
  vi.stubGlobal("BroadcastChannel", BroadcastChannel);
  const wire: string[] = [];
  const server = pc();
  let answer!: () => void;
  const first = await page(server.answer, { wire, save: new Promise<void>((resolve) => { answer = resolve; }) });
  await first.dispatch({ type: "updateBot", botId: bot.id, patch: { name: "Slow" } });
  await vi.waitFor(() => expect(wire).toEqual(["Slow"]));
  const second = await page(server.answer, { wire });
  const third = await page(server.answer, { wire });
  const settled = vi.fn();
  await second.dispatch({ ...rewrite, onSettled: settled });
  await third.dispatch({ type: "interrupt", botId: bot.id });
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.any(Error)));
  await first.act(async () => answer());
  await second.act(async () => storageChanged());
  expect(wire).toEqual(["Slow"]);
});

it("does not hold a line behind another chat's unfinished line for the same bot", async () => {
  const server = pc();
  let release!: () => void;
  const first = await page(async (post) => {
    await new Promise<void>((resume) => { release = resume; });
    return server.answer(post);
  });
  await first.send("old");
  const next = await page(server.answer);
  await next.dispatch({ type: "send", botId: bot.id, threadId: "other", text: "new", sendId: "new", keep: { draftId: "other", text: "new" } });
  await first.act(async () => release());
  expect([...server.kept.keys()]).toEqual(["new", "old"]);
});

it.each([undefined, group.id])("an online tab sends both lines while the other sleeps, once in order (group: %s)", async (groupId) => {
  const wire: string[] = [];
  const server = pc();
  const first = await page(server.answer, { wire });
  await first.drop();
  await first.send("one", { groupId });
  const second = await page(server.answer, { wire });
  await second.send("two", { groupId });
  expect(wire).toEqual(["one", "two"]);
  await first.back(server.answer);
  expect(wire).toEqual(["one", "two"]);
  expect(stored()).toEqual([]);
});

it("keeps a save handed over by another window separate from an earlier rename that could fail", async () => {
  const wire: string[] = [];
  const first = await page(pc().answer, { wire });
  const second = await page(pc().answer, { wire });
  await first.drop();
  await second.dispatch({ type: "updateBot", botId: bot.id, patch: { name: "Rose" } });
  await first.dispatch({ type: "updateBot", botId: bot.id, patch: { description: "Check stock" } });
  await second.act(async () => storageChanged());
  await second.act(async () => second.store().flushBotPatches(bot.id));
  expect(wire).toEqual(["Rose", "Check stock"]);
  expect(changes()).toEqual([]);
});

it("takes the next rename from a disconnected tab even if it missed the earlier one", async () => {
  const server = pc();
  const wire: string[] = [];
  const first = await page(server.answer, { wire });
  const second = await page(server.answer, { wire });
  await first.drop();
  await second.dispatch(rename("First"));
  await first.dispatch(rename("Second"));
  await second.act(async () => storageChanged());
  await first.back(server.answer);
  expect(wire).toEqual(["First", "Second"]);
  expect(changes()).toEqual([]);
});

it("keeps the last letters typed offline while another tab is saving the first ones", async () => {
  const server = pc();
  const wire: string[] = [];
  let answer!: () => void;
  const first = await page(server.answer, { wire });
  const second = await page(server.answer, { wire, save: new Promise<void>((resolve) => { answer = resolve; }) });
  await first.drop();
  await first.dispatch({ type: "updateBot", botId: bot.id, patch: { name: "Rose" } });
  await second.act(async () => storageChanged());
  await vi.waitFor(() => expect(wire).toEqual(["Rose"]));
  await first.dispatch({ type: "updateBot", botId: bot.id, patch: { name: "Rosemary" } });
  await second.act(async () => storageChanged());
  await second.act(async () => answer());
  await first.back(server.answer);
  await vi.waitFor(() => expect(wire).toEqual(["Rose", "Rosemary"]));
  expect(changes()).toEqual([]);
});

it.each(["before", "after"])("a pick finished in another window stops covering a newer pick %s the storage event", async (when) => {
  const server = pc();
  const wire: string[] = [];
  const first = await page(server.answer, { wire });
  const second = await page(server.answer, { wire });
  await first.drop();
  await first.dispatch(pick);
  await second.act(async () => storageChanged());
  expect(wire).toEqual(["b1"]);
  if (when === "after") await first.act(async () => storageChanged());
  await first.dispatch({ type: "groupPatched", group });
  if (when === "before") await first.act(async () => storageChanged());
  await first.back(server.answer);
  expect(first.store().state.groups[0]?.defaultResponder).toEqual(group.defaultResponder);
  expect(wire).toEqual(["b1"]);
});

it("a finished pick from a disconnected tab leaves a newer model in place before the storage event", async () => {
  const server = pc();
  const wire: string[] = [];
  const first = await page(server.answer, { wire });
  const second = await page(server.answer, { wire });
  await first.drop();
  await first.dispatch({ type: "setModel", botId: bot.id, selection: { instanceId: "inst", model: "next" } });
  await second.act(async () => storageChanged());
  expect(wire).toEqual(["next"]);
  await first.dispatch({ type: "botPatched", bot });
  await first.act(async () => storageChanged());
  await first.back(server.answer);
  expect(first.store().state.bots[0]?.modelSelection).toEqual(bot.modelSelection);
  expect(wire).toEqual(["next"]);
});

it("keeps a line, both names and a pick in order when two windows take over a third one's work", async () => {
  const server = pc();
  const wire: string[] = [];
  const first = await page(server.answer, { wire });
  const second = await page(server.answer, { wire });
  const third = await page(server.answer, { wire });
  await first.drop();
  await first.send("one", { groupId: group.id });
  await first.dispatch(rename("First"));
  await first.dispatch(rename("Second"));
  await first.dispatch(pick);
  await first.send("two", { groupId: group.id });
  expect(wire).toEqual([]);
  await second.act(async () => storageChanged());
  await third.settle();
  await first.back(server.answer);
  await vi.waitFor(() => expect([stored(), changes()]).toEqual([[], []]));
  expect(wire).toEqual(["one", "First", "Second", "b1", "two"]);
});

it("a reload shows the name and instructions waiting in another window until the PC can take them", async () => {
  const wire: string[] = [];
  const server = pc();
  const first = await page(server.answer, { wire: [], save: new Promise(() => {}) });
  await first.dispatch(rename("After"));
  await first.dispatch({ type: "patchGroup", groupId: group.id, patch: { bulletin: "Afterwards" } });
  await first.dispatch(pick);
  const next = await page(server.answer, { wire });
  const room = () => next.store().state.groups[0]!;
  expect(room()).toMatchObject({ name: "After", bulletin: "Afterwards", defaultResponder: { botId: "b1" } });
  await next.dispatch(rename("Latest"));
  await next.dispatch({ type: "groupPatched", group });
  expect(room()).toMatchObject({ name: "Latest", bulletin: "Afterwards" });
  expect(wire).toEqual([]);
});

it("shows a waiting model pick in the second window that sends behind it, even if the first closes", async () => {
  const wire: string[] = [];
  const server = pc();
  const first = await page(server.answer, { wire: [], save: new Promise(() => {}) });
  await first.dispatch({ type: "setModel", botId: bot.id, selection: { instanceId: "inst", model: "next" } });
  const second = await page(server.answer, { wire });
  const shown = () => second.store().state.bots[0]!.modelSelection.model;
  expect(shown()).toBe("next");
  await second.dispatch({ type: "botPatched", bot: { ...bot, name: "After" } });
  expect(shown()).toBe("next");
  await second.send("line");
  expect(wire).toEqual([]);
  await first.close();
  await second.settle();
  expect(wire).toEqual(["next", "line"]);
  expect(shown()).toBe("next");
});

it.each(["edit", "rename"] as const)("without locks the first window does not repeat the %s the second one finished", async (kind) => {
  const wire: string[] = [];
  const first = await page(pc().answer, { locks: false, wire });
  await first.drop();
  await first.dispatch(kind === "edit" ? rewrite : rename("rename"));
  const second = await page(pc().answer, { locks: false, wire });
  const earlier = kind === "rename" ? [kind] : [];
  expect(wire).toEqual(earlier);
  await second.dispatch(kind === "edit" ? { ...rewrite, text: "Later" } : rename("Later"));
  await first.back();
  expect(wire).toEqual([...earlier, "Later"]);
  expect(changes()).toEqual([]);
});

it("without locks a reload can still put both windows' earlier lines before a waiting rename", async () => {
  const server = pc();
  const first = await page(server.answer, { locks: false });
  const second = await page(() => new Promise(() => {}), { locks: false });
  await first.drop();
  await first.send("one", { groupId: group.id });
  await second.send("two", { groupId: group.id });
  await second.dispatch(rename("After"));
  expect(stored()).toHaveLength(2);
  await first.close();
  await second.close();
  const wire: string[] = [];
  await page(server.answer, { locks: false, wire });
  expect(wire).toEqual(["one", "two", "After"]);
  expect([stored(), changes()]).toEqual([[], []]);
});

it("uses the earlier lines' ids when a second window also numbers its line one", async () => {
  const wire: string[] = [];
  const server = pc();
  const first = await page(server.answer, { wire });
  const second = await page(server.answer, { wire });
  await first.drop();
  for (const id of ["one", "two"]) await first.send(id, { groupId: group.id });
  await second.send("three", { groupId: group.id });
  expect(wire).toEqual([]);
  await second.act(async () => storageChanged());
  await first.back(server.answer);
  expect(wire).toEqual(["one", "two", "three"]);
  expect(stored()).toEqual([]);
});

it("keeps a later rename made before the second window heard the first, even when that window closes", async () => {
  const wire: string[] = [];
  const server = pc();
  let answer!: () => void;
  const first = await page(server.answer, { wire, save: new Promise<void>((resolve) => { answer = resolve; }) });
  await first.dispatch(rename("First"));
  const second = await page(server.answer, { wire });
  await second.dispatch(rename("Second"));
  expect(wire).toEqual(["First"]);
  await first.act(async () => storageChanged());
  await second.close();
  await first.act(async () => answer());
  expect(wire).toEqual(["First", "Second"]);
  expect(changes()).toEqual([]);
});

it("the window that comes back first sends only the line that was not taken back", async () => {
  const first = await page(pc().answer);
  await first.drop();
  await first.send("one");
  await first.send("two");
  const server = pc();
  const second = await page(lost, { online: false });
  expect(second.rows()).toEqual(["one", "two"]);
  await first.act(async () => first.store().dispatch({ type: "cancelWaiting", threadId: "t-bot", sendId: "two" }));
  await second.back(server.answer);
  expect(second.ids()).toEqual(["one"]);
  await first.back(server.answer);
  expect(first.ids()).toEqual([]);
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
