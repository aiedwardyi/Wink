// @vitest-environment happy-dom
// A message sent while the PC is out of reach: never lost, never sent once taken back, in the order it was written.
// Each page() is one window with its own modules; windows share localStorage, the stored files, the browser's locks and the PC.
import { afterEach, expect, it, vi } from "vitest";
import { openWindowLocks, removeWindowLocks } from "@/lib/testing/window-locks";
import type { Bot, Group, Message } from "@/state/store";

const bot: Bot = { id: "b1", threadId: "t-bot", name: "Bot", title: "", description: "", notifications: false, color: "blue", unread: false, busy: false, messages: [], modelSelection: { instanceId: "inst", model: "m" } };
const other: Bot = { ...bot, id: "b2", threadId: "t-other", name: "Other" };
const group: Group = { id: "g1", threadId: "t-group", name: "Room", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [] };
const draft = "bot:b1:t-bot";
const roomDraft = "group:g1:t-group";
type Post = { text: string; sendId: string; threadId: string; deliver?: string };
type Asked<T> = { result: T; onsuccess: (() => void) | null };
type FailedOpen = { onerror: (() => void) | null; error: DOMException };
type Live = { source: Source | null };
type Source = { onopen: (() => void) | null; onerror: (() => void) | null; onmessage: ((event: { data: string; lastEventId: string }) => void) | null };
const closers = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const close of closers) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  removeWindowLocks();
});

// Only the asynchronous put/get/delete operations used by waiting-files.
// Successful requests are durable across page() calls. No browser profile or real disk.
function fileStore() {
  const files = new Map<string, File>();
  function request<T>(result: T) {
    const r: Asked<T> = { result, onsuccess: null };
    queueMicrotask(() => r.onsuccess?.());
    return r;
  }
  const store = {
    put(file: File, id: string) { files.set(id, file); return request(id); },
    get(id: string) { return request(files.get(id)); },
    delete(id: string) { files.delete(id); return request(undefined); },
  };
  const db = { transaction: () => ({ objectStore: () => store }) };
  vi.stubGlobal("indexedDB", { open: () => request(db) });
  return files;
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const picture = (name: string) => Response.json({ path: "C:/pc/" + name, mime: "image/png", bytes: 3 }, { status: 201 });
const saved = (post: Post): Message => ({ id: "m-" + post.sendId, at: 1, role: "user", kind: "text", text: post.text, sendId: post.sendId });
const receipt = (post: Post) => Response.json({ ok: true, threadId: post.threadId, message: saved(post) });
const lost = async (): Promise<Response> => { throw new TypeError("Failed to fetch"); };
function computer(answers: { lookup?: () => Promise<Response> } = {}) {
  const files = fileStore();
  const posts: Post[] = [];
  const uploads: RequestInit[] = [];
  const deleted: string[] = [];
  const order: string[] = [];
  const messages: Message[] = [];
  const pc = {
    files, posts, uploads, deleted, order,
    takeBack: async () => Response.json({ cancelled: true }),
    interrupt: async () => Response.json({ ok: true, stopped: true, returned: [] }),
    patch: async () => Response.json({ error: "not in this test" }, { status: 404 }),
    bots: [bot, other], groups: [group], reachable: true, images: true,
    post: async (post: Post, _init: RequestInit) => receipt(post),
    upload: async (_init: RequestInit) => picture("photo-" + uploads.length + ".png"),
    messages, lookup: answers.lookup,
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Complete the deferred instance lookup in the mount's act, before a picture can be picked.
  let idleId = 0;
  vi.stubGlobal("requestIdleCallback", (run: IdleRequestCallback) => {
    queueMicrotask(() => run({ didTimeout: false, timeRemaining: () => 10 }));
    return ++idleId;
  });
  vi.stubGlobal("cancelIdleCallback", () => {});
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = String(url);
    if (path === "/api/health") return pc.reachable ? Response.json({}) : lost();
    if (path.startsWith("/api/uploads")) {
      if (!pc.reachable) return lost();
      if (path === "/api/uploads") return Response.json({ id: "clip", offset: 0 });
      const offset = Number(new URL(path, "http://pc").searchParams.get("offset"));
      if (!(init.body instanceof Blob)) throw new Error("expected a chunk");
      const end = offset + init.body.size;
      order.push("chunk " + offset);
      return Response.json({ offset: end, done: end === 9 * 1024 ** 2, path: "C:/pc/clip.mp4" });
    }
    if (path === "/api/bots?messages=200") return Response.json({ bots: pc.bots, groups: pc.groups, computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", driverKind: "claude", displayName: "Engine", snapshot: { state: "available" }, capabilities: { images: pc.images } }] });
    if (path.endsWith("/messages") && init.method === "POST") {
      if (init.signal?.aborted) throw init.signal.reason;
      if (!pc.reachable) return lost();
      const post: Post = JSON.parse(String(init.body));
      posts.push(post);
      order.push("send " + post.text);
      return pc.post(post, init);
    }
    if (path === "/api/attachments") {
      if (!pc.reachable) return lost();
      uploads.push(init);
      return pc.upload(init);
    }
    if (path.startsWith("/api/threads/") && path.includes("/messages?")) {
      return pc.lookup ? pc.lookup() : pc.reachable ? Response.json({ messages: pc.messages }) : lost();
    }
    if (path.includes("/queue/") && init.method === "DELETE") {
      if (!pc.reachable) return lost();
      deleted.push(path.split("/").at(-1)!);
      order.push("take back " + path.split("/").at(-1)!);
      return pc.takeBack();
    }
    if (path === "/api/bots/b1" && init.method === "PATCH") return pc.patch();
    if (path.endsWith("/interrupt")) return pc.reachable ? pc.interrupt() : lost();
    return Response.json({ error: "unrelated" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return pc;
}

async function page(pc: ReturnType<typeof computer>, options: { room?: boolean; cold?: boolean; replyTo?: Message; locks?: boolean } = {}) {
  const closeLocks = options.locks === false ? undefined : openWindowLocks();
  vi.resetModules();
  const [{ act, createElement }, { createRoot }, { StoreProvider, useStore }, { Composer }, drafts, jobs, reload] = await Promise.all([
    import("react"), import("react-dom/client"), import("@/state/store"), import("./Composer"),
    import("@/lib/drafts"), import("@/lib/big-upload"), import("@/lib/reload-hold"),
  ]);
  const live: Live = { source: null };
  class FakeEventSource {
    onopen = null; onerror = null; onmessage = null;
    close = () => { if (live.source === this) live.source = null; };
    constructor() { live.source = this; }
  }
  vi.stubGlobal("EventSource", FakeEventSource);
  let store!: ReturnType<typeof useStore>;
  const threadId = options.room ? group.threadId : bot.threadId;
  const waiting = () => (store.state.acceptedSends[threadId] ?? []).filter((entry) => "waiting" in entry && entry.waiting);
  const texts = () => waiting().map((entry) => entry.text);
  const quoteUsed = vi.fn();
  function Probe() {
    store = useStore();
    return createElement(Composer, options.room
      ? { group: store.state.groups[0] ?? pc.groups[0], members: [store.state.bots[0] ?? bot] }
      : { bot: store.state.bots[0] ?? pc.bots[0], replyTo: options.replyTo, onConsumeReply: quoteUsed });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  const close = async () => {
    await act(async () => root.unmount());
    host.remove();
    closeLocks?.();
    closers.delete(close);
  };
  closers.add(close);
  const settle = () => act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); });
  const back = async () => {
    pc.reachable = true;
    await vi.waitFor(() => expect(live.source).toBeTruthy(), { timeout: 3200 });
    await act(async () => {
      live.source!.onopen!();
      live.source!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: store.state.hydrated, cursor: "c1" }), lastEventId: "" });
    });
    await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
    await vi.waitFor(() => expect(store.state.instances).toHaveLength(1));
    await settle();
  };
  const drop = async () => {
    pc.reachable = false;
    await act(async () => live.source!.onerror!());
    await settle();
  };
  if (!options.cold) await back();
  const box = host.querySelector("textarea")!;
  async function type(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function send(value: string, after = false) {
    await type(value);
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: after, bubbles: true, cancelable: true })); });
    await settle();
  }
  async function pick(name = "photo.png") {
    const before = jobs.uploadJobs().size;
    const file = new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => expect(jobs.uploadJobs().size).toBe(before + 1));
    await settle();
  }
  const cancel = async (sendId: string) => {
    await act(async () => store.dispatch({ type: "cancelWaiting", threadId, sendId }));
    await settle();
  };
  const frame = async (data: object) => {
    await act(async () => live.source!.onmessage!({ data: JSON.stringify(data), lastEventId: "" }));
    await settle();
  };
  const button = (name: string) => act(async () => Array.from(host.querySelectorAll("button")).find((each) => (each.textContent || each.getAttribute("aria-label")) === name)!.click());
  const notSent = () => drafts.failedComposerSends(options.room ? roomDraft : draft).map((entry) => entry.text);
  return { act, store: () => store, host, box, button, texts, notSent, quoteUsed, drafts, jobs, reload, settle, frame, close, back, drop, type, send, pick, waiting, cancel };
}

/** What a browser tells its other windows once one of them has changed the stored lines. */
async function storageChanged(...views: Awaited<ReturnType<typeof page>>[]) {
  await views[0]!.act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: "omb-failed-sends" })); });
  for (const view of views) await view.settle();
}

/** Site storage that can be switched off and on again while a page is open. */
function switchStorage() {
  const disk = localStorage;
  let blocked = false;
  const storage = () => {
    if (blocked) throw new DOMException("site storage disabled", "SecurityError");
    return disk;
  };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage().getItem(key), setItem: (key: string, value: string) => storage().setItem(key, value),
    removeItem: (key: string) => storage().removeItem(key), key: (i: number) => storage().key(i), get length() { return storage().length; },
  });
  return (off: boolean) => { blocked = off; };
}

// Fit the saved draft and small changes, but not a second, larger send record.
function nearQuota() {
  const store = localStorage;
  let denied = false;
  const used = () => Array.from({ length: store.length }, (_, i) => store.key(i)!)
    .reduce((n, k) => n + k.length + store.getItem(k)!.length, 0);
  let limit = Infinity;
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store),
    key: store.key.bind(store), get length() { return store.length; },
    setItem(key: string, value: string) {
      const prior = store.getItem(key);
      const size = used() - (prior === null ? 0 : prior.length + key.length) + key.length + value.length;
      if (size > limit) {
        if (key === "omb-failed-sends") denied = true;
        throw new DOMException("full", "QuotaExceededError");
      }
      store.setItem(key, value);
    },
  });
  return { fill: () => { limit = used() + 155; }, free: () => { limit = Infinity; }, denied: () => denied };
}

const quoted: Message = { id: "asked", at: 1, role: "bot", kind: "text", text: "which one?" };
/** Never answers; ends only when the window gives the request up. */
const silent = (_post: Post, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
const busyAnswer = () => Response.json({ error: "attachment service unavailable" }, { status: 503 });

it.each(["pick", "paste", "drop"])("a %s during a 27 second restart finishes in the box without a tap", async (how) => {
  const pc = computer();
  const view = await page(pc);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await view.drop();
  if (how === "pick") await view.pick();
  else {
    const files = [new File(["abc"], "shot.png", { type: "image/png" })];
    const event = new Event(how, { bubbles: true, cancelable: true });
    Object.defineProperty(event, how === "paste" ? "clipboardData" : "dataTransfer", { value: { files, types: ["Files"], getData: () => "" } });
    await view.act(async () => (how === "paste" ? view.box : window).dispatchEvent(event));
  }
  await view.act(async () => { await vi.advanceTimersByTimeAsync(27_000); });
  const tray = () => view.host.querySelector("[data-attachment-tray]")?.textContent;
  expect.soft(tray()).toContain("Sends next");
  expect.soft(view.reload.reloadHeld()).toBe(true);
  await view.back();
  expect(pc.uploads).toHaveLength(1);
  expect(view.drafts.getDraftAttachments(localStorage, draft)).toMatchObject([{ kind: "image", path: "C:/pc/photo-1.png" }]);
  expect(tray()).not.toContain("Sends next");
  expect(view.reload.reloadHeld()).toBe(false);
});

it("Try again asks the PC on every tap and forgets the old failure while it waits for the answer", async () => {
  const pc = computer();
  const view = await page(pc);
  pc.upload = async () => busyAnswer();
  await view.pick();
  const retry = () => view.button("Didn't upload · Try again");
  await retry();
  expect(pc.uploads).toHaveLength(2);
  const next = pending<Response>();
  pc.upload = () => next.promise;
  await retry();
  expect(pc.uploads).toHaveLength(3);
  expect(new Set(pc.uploads.map((upload) => upload.signal)).size).toBe(3);
  expect.soft(view.host.querySelector<HTMLButtonElement>('button[title="Send after the upload finishes"]')?.disabled).toBe(true);
  await view.act(async () => next.resolve(Response.json({ code: "disk_full" }, { status: 507 })));
  expect.soft(view.host.textContent).toContain("There isn't enough space");
  pc.upload = async () => picture("fresh.png");
  await retry();
  expect(pc.uploads).toHaveLength(4);
  const ids = pc.uploads.map((upload) => new Headers(upload.headers).get("x-attachment-id"));
  expect(ids[0]).toBeTruthy();
  expect(new Set(ids).size).toBe(1);
  expect(view.drafts.getDraftAttachments(localStorage, draft)).toMatchObject([{ path: "C:/pc/fresh.png" }]);
});

it("a lost picture reply before the stream notices goes again with the same id", async () => {
  const pc = computer();
  const view = await page(pc);
  pc.upload = () => { pc.reachable = false; return lost(); };
  await view.pick();
  expect(view.host.querySelector("[data-attachment-tray]")?.textContent).toContain("Sends next");
  pc.upload = async () => picture("first.png");
  await view.back();
  const ids = pc.uploads.map((upload) => new Headers(upload.headers).get("x-attachment-id"));
  expect(ids[0]).toBeTruthy();
  expect(ids).toEqual([ids[0], ids[0]]);
  expect(view.drafts.getDraftAttachments(localStorage, draft)).toMatchObject([{ path: "C:/pc/first.png" }]);
});

it("a phone that lost the PC while hidden finishes the same picture on return", async () => {
  const pc = computer();
  const view = await page(pc);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  pc.upload = () => { pc.reachable = false; return lost(); };
  await view.pick();
  visibility.mockReturnValue("visible");
  pc.upload = async () => picture("back.png");
  await view.act(async () => document.dispatchEvent(new Event("visibilitychange")));
  await view.back();
  expect(view.drafts.getDraftAttachments(localStorage, draft)).toMatchObject([{ path: "C:/pc/back.png" }]);
});

it("a picture opened from disk waits with the line while its copy cannot reach the PC", async () => {
  const pc = computer();
  pc.images = false;
  vi.stubGlobal("ogb", { getPathForFile: () => "C:/pics/cat.png" });
  const view = await page(pc);
  await view.drop();
  await view.pick("cat.png");
  expect.soft(view.host.querySelector("[data-attachment-tray]")?.textContent).toContain("Sends next");
  await view.send("look");
  expect.soft(view.waiting()).toHaveLength(1);
  await view.back();
  expect(pc.uploads).toHaveLength(1);
  expect(pc.posts.map((post) => post.text)).toEqual([expect.stringMatching(/look.*C:\/pics\/cat.png.*preview="C:\/pc\/photo-1.png"/s)]);
});

it("a big picture from disk keeps its place while the smaller copy waits", async () => {
  const pc = computer();
  vi.stubGlobal("ogb", { getPathForFile: () => "C:/pics/big.png" });
  const view = await page(pc);
  const small = pending<string>();
  vi.spyOn(await import("@/lib/shrink-image"), "shrunkPicture").mockImplementation(() => small.promise);
  await view.drop();
  const input = view.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File([new Uint8Array(6 * 1024 ** 2)], "big.png", { type: "image/png" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await view.act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect.soft(view.host.querySelector("[data-attachment-tray]")?.textContent).toContain("Sends next");
  await view.send("big");
  expect.soft(view.waiting()).toHaveLength(1);
  await view.back();
  await view.act(async () => small.resolve("C:/pc/small.png"));
  await view.settle();
  expect(pc.posts.map((post) => post.text)).toEqual([expect.stringMatching(/big.*C:\/pc\/small.png.*C:\/pics\/big.png/s)]);
});

it("Retry of a refused pair skips the picture that made it, even with a new draft in the box", async () => {
  const pc = computer();
  const view = await page(pc);
  await view.drop();
  await view.pick("one.png");
  await view.pick("two.png");
  await view.send("both");
  await view.type("next");
  pc.upload = async () => pc.uploads.length === 1 ? picture("one.png") : Response.json({}, { status: 507 });
  await view.back();
  expect(view.notSent()).toEqual(["both"]);
  expect(pc.uploads).toHaveLength(2);
  pc.upload = async () => picture("two.png");
  await view.button("Retry");
  await view.settle();
  expect.soft(pc.uploads).toHaveLength(3);
  expect(pc.posts.map((post) => post.text)).toEqual([expect.stringMatching(/both.*one.png.*two.png/s)]);
  expect(view.box.value).toBe("next");
});

it("a shared group sends a clip, a picture and a document once in pick order after a long disconnect", async () => {
  const pc = computer();
  pc.groups[0] = { ...group, hosted: { roomId: "people" } };
  const view = await page(pc, { room: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await view.drop();
  const files = [
    new File([new Uint8Array(9 * 1024 ** 2)], "clip.mp4", { type: "video/mp4" }),
    new File(["pic"], "photo.png", { type: "image/png" }),
    new File(["pdf"], "plan.pdf", { type: "application/pdf" }),
  ];
  const input = view.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await view.act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await view.act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
  expect.soft(view.host.querySelector("[data-attachment-tray]")?.textContent?.match(/Sends next/g)).toHaveLength(3);
  await view.send("all three");
  await view.send("then this");
  expect(view.waiting()).toHaveLength(2);
  pc.upload = async (init) => new Headers(init.headers).has("x-attachment-name")
    ? Response.json({ path: "C:/pc/plan.pdf", name: "plan.pdf", mime: "application/octet-stream", bytes: 3 }) : picture("one.png");
  await view.back();
  expect(pc.order.slice(0, 2)).toEqual(["chunk 0", "chunk 8388608"]);
  expect(pc.uploads).toHaveLength(2);
  expect(pc.posts.map((post) => post.text)).toEqual([expect.stringMatching(/all three.*clip.mp4.*one.png.*plan.pdf/s), "then this"]);
  expect(pc.posts[0]).toMatchObject({ attached: [{ name: "clip.mp4" }, { name: "photo.png" }, { name: "plan.pdf" }] });
});

it.each([false, true])("Send keeps one picture already reaching the PC before the live link opens (group=%s)", async (room) => {
  const pc = computer();
  const view = await page(pc, { room });
  await view.drop();
  pc.reachable = true;
  const first = pending<Response>();
  pc.upload = async (init) => {
    init.signal?.addEventListener("abort", () => first.resolve(picture("late.png")));
    return pc.uploads.length === 1 ? first.promise : picture("duplicate.png");
  };
  await view.pick();
  await view.send("look");
  await view.send("after");
  await view.back();
  expect.soft(pc.uploads[0]?.signal?.aborted).toBe(false);
  await view.act(async () => first.resolve(picture("first.png")));
  await view.settle();
  expect(pc.uploads).toHaveLength(1);
  expect(pc.posts.map((post) => post.text)).toEqual(['look\n\n<attached-image path="C:/pc/first.png" />', "after"]);
  expect(pc.files.size).toBe(0);
});

it("a removed picture stays gone across reconnects", async () => {
  const pc = computer();
  const view = await page(pc);
  await view.drop();
  await view.pick();
  await view.button("Cancel upload");
  await view.back();
  expect(pc.uploads).toEqual([]);
  expect(view.drafts.getDraftAttachments(localStorage, draft)).toEqual([]);
  expect(view.jobs.uploadJobs().size).toBe(0);
});

it.each([[400, "file type"], [413, "too big"], [415, "file type"], [507, "enough space"]] as const)("a %i refusal stays with its chip even when the link drops", async (status, reason) => {
  const pc = computer();
  const view = await page(pc);
  pc.upload = async () => Response.json({ error: "refused", code: status === 400 ? "unsupported_type" : undefined }, { status });
  await view.pick();
  expect.soft(view.host.textContent).toContain(reason);
  await view.drop();
  await view.send("keep this");
  expect(view.box.value).toBe("keep this");
  expect(view.waiting()).toEqual([]);
  await view.back();
  expect(pc.uploads).toHaveLength(1);
  expect(pc.posts).toEqual([]);
});

for (const room of [false, true]) {
  const id = room ? roomDraft : draft;
  it((room ? "group" : "bot chat") + ": with no room left in the browser a line stays in the box with its file and quote", async () => {
    const pc = computer();
    const quota = nearQuota();
    const view = await page(pc, { room, replyTo: quoted });
    await view.drop();
    await view.pick();
    await view.type("keep this note");
    quota.fill();
    await view.send("keep this note");
    expect(quota.denied()).toBe(true);
    expect(view.box.value).toBe("keep this note");
    expect(view.drafts.getDraftAttachments(localStorage, id)).toHaveLength(1);
    expect(view.quoteUsed).not.toHaveBeenCalled();
    expect(view.texts()).toEqual([]);
    expect(view.notSent()).toEqual([]);
    await view.close();
    const next = await page(pc, { room });
    expect(next.box.value).toBe("keep this note");
    expect(next.drafts.getDraftAttachments(localStorage, id)).toHaveLength(1);
    expect(pc.posts).toEqual([]);
  });

  it((room ? "group" : "bot chat") + ": once the browser has room again the same line waits with its file and goes out", async () => {
    const pc = computer();
    const quota = nearQuota();
    const view = await page(pc, { room });
    await view.drop();
    await view.pick();
    await view.type("keep this note");
    quota.fill();
    await view.send("keep this note");
    expect(view.box.value).toBe("keep this note");
    quota.free();
    await view.send("keep this note");
    expect(view.box.value).toBe("");
    expect(view.waiting()).toHaveLength(1);
    await view.back();
    expect(pc.posts.map((post) => post.text)).toEqual(['keep this note\n\n<attached-image path="C:/pc/photo-1.png" />']);
  });
}

it("with no room left in the browser a line whose answer got lost comes back to the box", async () => {
  const pc = computer();
  const quota = nearQuota();
  const view = await page(pc);
  await view.type("keep this note");
  quota.fill();
  pc.post = silent;
  await view.send("keep this note");
  expect(pc.posts).toHaveLength(1);
  await view.drop();
  expect(view.box.value).toBe("keep this note");
  expect(view.texts()).toEqual([]);
  pc.post = async (post) => receipt(post);
  await view.back();
  expect(pc.posts).toHaveLength(1);
  await view.send("keep this note");
  // the same line as far as the PC is concerned
  expect(new Set(pc.posts.map((post) => post.sendId)).size).toBe(1);
});

it("with no room left in the browser a line for a busy group stays in the box", async () => {
  const pc = computer();
  pc.groups[0] = { ...group, working: true, busyBotId: bot.id };
  const quota = nearQuota();
  const view = await page(pc, { room: true });
  await view.type("after this");
  quota.fill();
  await view.send("after this", true);
  expect(view.drafts.getRoomHolds(localStorage, roomDraft)).toEqual([]);
  expect(view.box.value).toBe("after this");
  expect(view.drafts.storedDraft(roomDraft)).toBe("after this");
});

it("a line cancelled while its picture uploads never goes out, and no other window shows it", async () => {
  const pc = computer();
  const a = await page(pc);
  await a.drop();
  await a.pick();
  await a.send("private picture");
  const uploading = pending<Response>();
  pc.upload = () => uploading.promise;
  // the first window was hidden, so the next one shows the cached chat before it connects
  await a.act(async () => { window.dispatchEvent(new Event("pagehide")); });
  const b = await page(pc, { cold: true });
  await a.back();
  expect(pc.uploads).toHaveLength(1);
  await a.cancel(a.waiting()[0]!.sendId);
  await storageChanged(a, b);
  expect(b.waiting()).toEqual([]);
  expect(a.drafts.unconfirmedSends()).toEqual([]);
  await a.act(async () => uploading.resolve(picture("private.png")));
  await a.settle();
  expect(pc.posts).toEqual([]);
  expect(a.box.value).toBe("");
  expect(a.waiting()).toEqual([]);
  expect(a.notSent()).toEqual([]);
  expect(a.drafts.unconfirmedSends()).toEqual([]);
  expect(pc.files.size).toBe(0);
});

for (const [locks, answered] of [[true, true], [true, false], [false, true], [false, false]] as const) {
  it("two windows and one waiting picture leave one message" + (answered ? "" : ", also while the PC is slow to answer") + (locks ? "" : ", in a browser without locks"), async () => {
    const pc = computer();
    const a = await page(pc, { locks });
    await a.drop();
    await a.pick();
    await a.send("picture");
    const first = pending<Response>();
    const slow = pending<void>();
    pc.upload = () => (pc.uploads.length === 1 ? first.promise : Promise.resolve(picture("second.png")));
    const { acceptedSendMatch } = await import("../../server/send-idempotency");
    pc.post = async (post) => {
      const match = acceptedSendMatch(pc.messages.map(({ id, at, role, kind, text, sendId }) => ({ id, at, role, kind, text, sendId })), post.sendId, post.text);
      if (match.kind === "conflict") return Response.json({ error: "sendId already belongs to another message" }, { status: 409 });
      if (match.kind === "none") pc.messages.push(saved(post));
      if (!answered) await slow.promise;
      return receipt(post);
    };
    await a.back();
    expect(pc.uploads).toHaveLength(1);
    const b = await page(pc, { locks });
    await b.settle();
    expect(pc.uploads).toHaveLength(locks ? 1 : 2);
    await a.act(async () => first.resolve(picture("first.png")));
    await a.settle();
    await a.act(async () => slow.resolve());
    await a.settle();
    expect(pc.messages).toHaveLength(1);
    if (locks) expect(pc.posts).toHaveLength(1);
    expect(new Set(pc.posts.map((post) => post.sendId)).size).toBe(1);
    expect(a.box.value).toBe("");
    expect(a.notSent()).toEqual([]);
    expect(b.box.value).toBe("");
    expect(a.drafts.unconfirmedSends()).toEqual([]);
    expect(pc.files.size).toBe(0);
  });
}

/** A line the PC took into its queue, whose answer never came. */
async function unanswered(pc: ReturnType<typeof computer>, text: string) {
  const view = await page(pc);
  pc.post = silent;
  await view.send(text, true);
  await view.drop();
  pc.post = async (post) => receipt(post);
  return { view, id: pc.posts[0]!.sendId };
}

for (const reloaded of [false, true]) {
  it("Cancel on a line the PC may have takes it back there too, before any later line" + (reloaded ? ", also after a reload" : ""), async () => {
    const pc = computer();
    pc.bots[0] = { ...bot, busy: true, activity: "working" };
    const { view, id } = await unanswered(pc, "hold the order");
    // plain requests work again before the live connection is back
    pc.reachable = true;
    expect(view.texts()).toEqual(["hold the order"]);
    await view.cancel(id);
    expect(view.waiting()).toEqual([]);
    pc.reachable = false;
    await view.send("order two instead", true);
    let last = view;
    if (reloaded) {
      await view.close();
      last = await page(pc);
    } else await view.back();
    expect(pc.deleted).toEqual([id]);
    expect(pc.order).toEqual(["send hold the order", "take back " + id, "send order two instead"]);
    expect(last.drafts.unconfirmedSends()).toEqual([]);
    expect(last.box.value).toBe("");
    await last.close();
    await page(pc);
    expect(pc.order).toHaveLength(3);
  });
}

it("a line taken back is kept until the PC has answered that", async () => {
  const pc = computer();
  const { view, id } = await unanswered(pc, "hold the order");
  await view.cancel(id);
  pc.takeBack = lost;
  pc.lookup = lost;
  await view.back();
  expect(pc.deleted).toEqual([id]);
  pc.takeBack = async () => Response.json({ cancelled: true });
  pc.lookup = undefined;
  await view.back();
  expect(pc.deleted).toEqual([id, id]);
  expect(pc.posts).toHaveLength(1);
  expect(view.drafts.unconfirmedSends()).toEqual([]);
});

it("a line taken back too late shows as an ordinary sent line", async () => {
  const pc = computer();
  const { view, id } = await unanswered(pc, "hold the order");
  await view.cancel(id);
  pc.messages.push(saved(pc.posts[0]!));
  pc.takeBack = async () => Response.json({ cancelled: false, running: true });
  await view.back();
  expect(view.store().state.bots[0]!.messages.map((row) => row.text)).toEqual(["hold the order"]);
  expect(view.waiting()).toEqual([]);
  expect(view.notSent()).toEqual([]);
  expect(pc.posts).toHaveLength(1);
});

it("Cancel on a line that never left asks nothing of the PC", async () => {
  const pc = computer();
  const view = await page(pc);
  await view.drop();
  await view.send("not yet");
  await view.cancel(view.waiting()[0]!.sendId);
  await view.back();
  expect(pc.deleted).toEqual([]);
  expect(pc.posts).toEqual([]);
});

it("a picture that fails alone goes back to the box, and the next line and every other chat go on", async () => {
  const pc = computer();
  const view = await page(pc);
  pc.upload = async () => busyAnswer();
  let elsewhere: RequestInit = {};
  pc.post = async (post, init) => {
    if (post.text !== "unrelated") return receipt(post);
    elsewhere = init;
    return silent(post, init);
  };
  await view.act(async () => view.store().dispatch({ type: "send", botId: other.id, threadId: other.threadId, text: "unrelated", sendId: "unrelated-line-01", keep: { draftId: "bot:b2:t-other", text: "unrelated" } }));
  await view.pick();
  expect([...view.jobs.uploadJobs().values()][0]?.phase).toBe("failed");
  const uploading = pending<Response>();
  pc.upload = () => uploading.promise;
  await view.send("picture");
  await view.send("plain follow-up");
  expect(pc.posts.map((post) => post.text)).toEqual(["unrelated"]);
  await view.act(async () => uploading.resolve(busyAnswer()));
  await view.settle();
  const healthy = () => ({ live: view.store().state.connected, cut: elsewhere.signal?.aborted, box: view.box.value, files: view.drafts.getDraftAttachments(localStorage, draft).length, waiting: view.texts() });
  expect(healthy()).toEqual({ live: true, cut: false, box: "picture", files: 1, waiting: [] });
  expect(pc.posts.map((post) => post.text)).toEqual(["unrelated", "plain follow-up"]);
  pc.upload = async () => busyAnswer();
  await view.send("picture");
  expect(healthy()).toEqual({ live: true, cut: false, box: "picture", files: 1, waiting: [] });
  expect(view.drafts.unconfirmedSends()).toHaveLength(1);
});

it("a picture that fails while the PC answers nothing waits for the link with its line", async () => {
  const pc = computer();
  const view = await page(pc);
  pc.upload = lost;
  await view.pick();
  pc.lookup = lost;
  await view.send("picture");
  expect(view.store().state.connected).toBe(false);
  expect(view.waiting()).toHaveLength(1);
  expect(view.box.value).toBe("");
  pc.upload = async () => picture("photo.png");
  pc.lookup = undefined;
  await view.back();
  expect(pc.posts.map((post) => post.text)).toEqual(['picture\n\n<attached-image path="C:/pc/photo.png" />']);
});

it("a reload after the upload but before the answer lets go of the stored picture once the message is there", async () => {
  const pc = computer();
  const view = await page(pc);
  await view.drop();
  await view.pick();
  await view.send("see this");
  pc.post = silent;
  await view.back();
  expect(pc.posts).toHaveLength(1);
  expect(pc.posts[0]!.text).toContain("C:/pc/photo-1.png");
  expect(pc.files.size).toBe(1);
  pc.bots[0] = { ...bot, messages: [saved(pc.posts[0]!)] };
  await view.close();
  const next = await page(pc);
  expect(next.drafts.unconfirmedSends()).toEqual([]);
  expect(pc.posts).toHaveLength(1);
  expect(pc.files.size).toBe(0);
});

for (const landed of [true, false]) {
  it("a waiting line stays behind an earlier one the PC is still asked about, " + (landed ? "which had arrived" : "which had not"), async () => {
    const pc = computer();
    const view = await page(pc);
    const lookup = pending<Response>();
    pc.lookup = () => lookup.promise;
    pc.post = lost;
    await view.send("first");
    const [earlier] = pc.posts;
    if (landed) pc.messages.push(saved(earlier!));
    pc.lookup = undefined;
    await view.drop();
    await view.send("second");
    pc.order.length = 0;
    pc.post = async (post) => receipt(post);
    await view.back();
    expect(pc.order).toEqual([]);
    await view.act(async () => lookup.resolve(Response.json({ messages: pc.messages })));
    await view.settle();
    expect(pc.order).toEqual(landed ? ["send second"] : ["send first", "send second"]);
    expect(view.box.value).toBe("");
    expect(view.notSent()).toEqual([]);
    expect(view.waiting()).toEqual([]);
  });
}

it("on a healthy link two lines go out at once, one request each", async () => {
  const pc = computer();
  const view = await page(pc);
  pc.post = silent;
  const before = vi.mocked(fetch).mock.calls.length;
  await view.send("first");
  await view.send("second");
  expect(vi.mocked(fetch).mock.calls.slice(before).map(([url]) => String(url))).toEqual(["/api/bots/b1/messages", "/api/bots/b1/messages"]);
  expect(pc.posts.map((post) => post.text)).toEqual(["first", "second"]);
});

it("Stop returns a finished file with the offline group line for the next send", async () => {
  const pc = computer();
  pc.groups[0] = { ...group, working: true, busyBotId: bot.id };
  const view = await page(pc, { room: true });
  const input = view.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await view.act(async () => {
    Object.defineProperty(input, "files", { value: [new File(["one"], "sky.csv", { type: "text/csv" })] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const chips = () => view.drafts.getDraftAttachments(localStorage, roomDraft);
  await vi.waitFor(() => expect(chips()[0]?.kind).toBe("file"));
  const before = chips();
  await view.drop();
  await view.send("check this");
  expect(view.texts()).toEqual([expect.stringContaining("sky.csv")]);
  await view.act(async () => view.host.querySelector<HTMLElement>('[data-orbit-composer-stop]')!.click());
  await vi.waitFor(() => expect(view.box.value).toBe("check this"));
  expect(chips()).toEqual(before);
  await view.back();
  await view.send(view.box.value);
  await vi.waitFor(() => expect(pc.posts.map((post) => post.text)).toEqual([expect.stringContaining("sky.csv")]));
  expect(pc.uploads).toHaveLength(1);
});

it.each(["opened again", "still open"])("Stop returns the finished picture of a private line in a window %s", async (when) => {
  const pc = computer();
  pc.bots[0] = { ...bot, busy: true, activity: "working", workingThreadId: bot.threadId };
  const view = await page(pc);
  const other = when === "still open" ? await page(pc) : undefined;
  const input = view.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await view.act(async () => {
    Object.defineProperty(input, "files", { value: [new File(["one"], "photo.png", { type: "image/png" })] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const chips = (from: typeof view) => from.drafts.getDraftAttachments(localStorage, draft);
  await vi.waitFor(() => expect(chips(view)[0]?.kind).toBe("image"));
  await view.drop();
  await other?.drop();
  await view.send("look at this");
  if (other) await storageChanged(view, other);
  await view.close();
  const next = other ?? await page(pc, { cold: true });
  await next.settle();
  expect(next.texts()).toEqual([expect.stringContaining("photo-1.png")]);
  await next.act(async () => next.store().dispatch({ type: "interrupt", botId: bot.id }));
  await next.settle();
  expect(next.texts()).toEqual([]);
  expect(next.box.value).toBe("look at this");
  expect(chips(next)).toMatchObject([{ kind: "image", path: "C:/pc/photo-1.png" }]);
});

/** Two lines held for a busy group, the second with a picture; Stop puts the first in the box and leaves the second Not sent. */
async function stoppedGroup() {
  const pc = computer();
  pc.groups[0] = { ...group, working: true, busyBotId: bot.id };
  const view = await page(pc, { room: true });
  await view.drop();
  await view.send("first hold", true);
  await view.pick();
  await view.send("second hold", true);
  expect(view.drafts.getRoomHolds(localStorage, roomDraft)).toHaveLength(2);
  await view.back();
  await view.act(async () => view.host.querySelector<HTMLElement>('button[aria-label="Stop this turn"]')!.click());
  await view.settle();
  expect(view.box.value).toBe("first hold");
  expect(view.notSent()).toEqual(["second hold"]);
  expect(pc.uploads).toHaveLength(0);
  return { pc, view };
}

for (const reloaded of [false, true]) {
  it("Retry on a Not sent line uploads its picture and sends both together" + (reloaded ? ", also after a reload" : ""), async () => {
    const { pc, view } = await stoppedGroup();
    let last = view;
    if (reloaded) {
      await view.close();
      pc.groups[0] = group;
      last = await page(pc, { room: true });
      expect(last.notSent()).toEqual(["second hold"]);
    }
    await last.button("Retry");
    await last.settle();
    expect(pc.uploads).toHaveLength(1);
    expect(pc.posts.map((post) => post.text)).toEqual(['second hold\n\n<attached-image path="C:/pc/photo-1.png" />']);
    expect(last.notSent()).toEqual([]);
    expect(pc.files.size).toBe(0);
  });
}

it("dismissing a Not sent line lets go of its stored picture", async () => {
  const { pc, view } = await stoppedGroup();
  expect(pc.files.size).toBe(1);
  await view.button("Dismiss failed message");
  await view.settle();
  expect(view.notSent()).toEqual([]);
  expect(pc.files.size).toBe(0);
});

it("Retry reads a stored picture again after the browser could not open its files", async () => {
  const { pc, view } = await stoppedGroup();
  await view.close();
  pc.groups[0] = group;
  const back = await page(pc, { room: true });
  const open = vi.fn().mockImplementationOnce(() => {
    const request: FailedOpen = { onerror: null, error: new DOMException("unavailable") };
    queueMicrotask(() => request.onerror?.());
    return request;
  }).mockImplementation(indexedDB.open);
  vi.stubGlobal("indexedDB", { open });
  await back.button("Retry");
  await back.settle();
  expect(back.notSent()).toEqual(["second hold"]);
  expect(pc.uploads).toHaveLength(0);
  await back.button("Retry");
  await back.settle();
  expect.soft(open).toHaveBeenCalledTimes(2);
  expect(pc.uploads).toHaveLength(1);
  expect(pc.posts.map((post) => post.text)).toEqual(['second hold\n\n<attached-image path="C:/pc/photo-1.png" />']);
});

it("a Not sent line that had arrived lets go of its stored picture", async () => {
  const { pc, view } = await stoppedGroup();
  const [row] = view.drafts.failedComposerSends(roomDraft);
  await view.act(async () => view.store().dispatch({ type: "messageAdded", threadId: group.threadId, message: saved({ text: row!.text, sendId: row!.sendId, threadId: group.threadId }) }));
  await view.settle();
  expect(view.notSent()).toEqual([]);
  expect(pc.files.size).toBe(0);
});

it("Stop after a reload puts a held picture back in the box, ready to send", async () => {
  const pc = computer();
  pc.groups[0] = { ...group, working: true, busyBotId: bot.id };
  const view = await page(pc, { room: true });
  await view.drop();
  await view.pick();
  await view.send("held", true);
  await view.close();
  const next = await page(pc, { room: true });
  await next.act(async () => next.host.querySelector<HTMLElement>('button[aria-label="Stop this turn"]')!.click());
  await next.settle();
  expect(next.box.value).toBe("held");
  expect(pc.uploads).toHaveLength(1);
  expect(next.drafts.getDraftAttachments(localStorage, roomDraft)).toMatchObject([{ kind: "image", path: "C:/pc/photo-1.png" }]);
  expect(pc.files.size).toBe(0);
});

it("a line cancelled while its request runs again does not come back when the link is cut", async () => {
  const pc = computer();
  const a = await page(pc);
  await a.drop();
  await a.send("take me back");
  await a.act(async () => { window.dispatchEvent(new Event("pagehide")); });
  const b = await page(pc, { cold: true });
  pc.post = silent;
  await a.back();
  expect(pc.posts).toHaveLength(1);
  const id = pc.posts[0]!.sendId;
  await a.cancel(id);
  await a.drop();
  expect(a.waiting()).toEqual([]);
  pc.post = async (post) => receipt(post);
  await a.back();
  await b.back();
  expect(pc.posts).toHaveLength(1);
  expect(pc.deleted).toContain(id);
  expect([a.box.value, b.box.value, ...a.notSent(), ...b.notSent()].filter(Boolean)).toEqual([]);
  expect(a.drafts.unconfirmedSends()).toEqual([]);
});

it("a line left by a window that closed goes out from the one still open", async () => {
  const pc = computer();
  const a = await page(pc);
  const b = await page(pc);
  await a.drop();
  await a.send("from the closed window");
  await a.close();
  await b.drop();
  await b.back();
  expect(pc.posts.map((post) => post.text)).toEqual(["from the closed window"]);
  expect(b.drafts.unconfirmedSends()).toEqual([]);
});

it("a line the PC refuses while two windows are open is one Not sent line", async () => {
  const pc = computer();
  const a = await page(pc);
  await a.drop();
  await a.send("refused");
  await a.close();
  const answers: (() => void)[] = [];
  pc.post = () => new Promise((resolve) => answers.push(() => resolve(Response.json({ error: "no" }, { status: 400 }))));
  const first = await page(pc);
  const second = await page(pc);
  expect(answers).toHaveLength(1);
  await first.act(async () => answers[0]!());
  await first.settle();
  expect(first.notSent()).toEqual(["refused"]);
  await first.close();
  await second.close();
  expect((await page(pc)).notSent()).toEqual(["refused"]);
});

it("a refused line does not write over something newer typed in another window", async () => {
  const pc = computer();
  const a = await page(pc);
  const answer = pending<Response>();
  pc.post = () => answer.promise;
  await a.send("refused");
  const b = await page(pc);
  await b.type("newer words");
  await a.act(async () => answer.resolve(Response.json({ error: "no" }, { status: 400 })));
  await a.settle();
  expect(a.notSent()).toEqual(["refused"]);
  expect(a.drafts.storedDraft(draft)).toBe("newer words");
});

it.each(["", "next"])("Stop in the other window returns one copy of a shared draft, later typing %j", async (later) => {
  const pc = computer();
  pc.bots[0] = { ...bot, busy: true, workingThreadId: bot.threadId };
  const uploading = pending<Response>();
  pc.upload = () => uploading.promise;
  const a = await page(pc, { locks: true });
  await a.pick();
  await a.act(async () => uploading.resolve(picture("photo-1.png")));
  await a.type("caption");
  const b = await page(pc, { locks: true });
  expect(b.box.value).toBe("caption");
  const keys = ["omb-drafts", "omb-draft-attachments"];
  const before = keys.map(key => localStorage.getItem(key));
  await a.drop();
  await b.drop();
  await a.send("caption");
  await a.close();
  await b.act(async () => {
    keys.forEach((key, i) => window.dispatchEvent(new StorageEvent("storage", { key, oldValue: before[i], newValue: localStorage.getItem(key) })));
  });
  await storageChanged(b);
  if (later) await b.type(later);
  await b.act(async () => b.host.querySelector<HTMLElement>("[data-orbit-composer-stop]")!.click());
  const words = later ? "caption\n\nnext" : "caption";
  expect.soft(b.box.value).toBe(words);
  expect.soft(b.host.querySelectorAll("[data-attachment-tray] img")).toHaveLength(1);
  await b.send(b.box.value);
  expect(b.texts()).toEqual([words + '\n\n<attached-image path="C:/pc/photo-1.png" />']);
});

it("a group line cancelled in one window is not sent by another when the group is free", async () => {
  const pc = computer();
  pc.groups[0] = { ...group, working: true, busyBotId: bot.id };
  const a = await page(pc, { room: true });
  await a.send("never mind", true);
  const b = await page(pc, { room: true });
  await a.act(async () => a.host.querySelector<HTMLElement>('button[aria-label="Stop this turn"]')!.click());
  expect(a.box.value).toBe("never mind");
  await b.act(async () => b.store().dispatch({ type: "groupPatched", group: { ...group, working: false, busyBotId: null } }));
  await b.settle();
  expect(pc.posts).toEqual([]);
});

const refusal = () => Response.json({ error: "invalid message" }, { status: 400 });

it("a line goes out once, with the model picked in its window, while another window reconnects", async () => {
  const pc = computer();
  const a = await page(pc);
  const b = await page(pc);
  await b.drop();
  pc.reachable = true;
  const saving = pending<Response>();
  pc.patch = () => saving.promise;
  const modelSelection = { instanceId: "inst", model: "new-model" };
  await a.act(async () => a.store().dispatch({ type: "setModel", botId: bot.id, selection: modelSelection }));
  await a.send("use my new model");
  await b.back();
  expect(pc.posts).toHaveLength(0);
  await a.act(async () => saving.resolve(Response.json({ bot: { ...bot, modelSelection } })));
  await a.settle();
  expect(pc.posts).toHaveLength(1);
});

it("a refusal shows in the window that sent the line and leaves the bot idle, while another window reconnects", async () => {
  const pc = computer();
  const a = await page(pc);
  const b = await page(pc);
  await b.drop();
  pc.reachable = true;
  const answer = pending<Response>();
  pc.post = async () => (pc.posts.length === 1 ? answer.promise : refusal());
  await a.send("ordinary line");
  await b.back();
  await a.act(async () => answer.resolve(refusal()));
  await a.settle();
  expect(pc.posts).toHaveLength(1);
  expect(a.box.value).toBe("ordinary line");
  expect(a.store().state.bots[0]!.busy).toBe(false);
});

for (const down of [false, true]) {
  it(down ? "a link that dropped while the tab was hidden sends an unanswered line again" : "coming back to a tab whose link is fine leaves a request alone", async () => {
    const pc = computer();
    const view = await page(pc);
    const answer = pending<Response>();
    pc.post = async (post, init) => {
      pc.messages = [saved(post)];
      return pc.posts.length > 1 ? receipt(post) : Promise.race([answer.promise, silent(post, init)]);
    };
    await view.send("already there");
    const visible = vi.spyOn(document, "visibilityState", "get");
    const turn = (state: DocumentVisibilityState) => view.act(async () => {
      visible.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await turn("hidden");
    if (down) await view.drop();
    await turn("visible");
    await view.back();
    await view.act(async () => answer.resolve(receipt(pc.posts[0]!)));
    await view.settle();
    expect(pc.posts).toHaveLength(down ? 2 : 1);
    expect(new Set(pc.posts.map((post) => post.sendId)).size).toBe(1);
    expect(view.box.value).toBe("");
  });
}

it("a short outage the stream did not notice does not hold up the chat", async () => {
  vi.stubGlobal("location", new URL("https://phone.example/"));
  const pc = computer();
  const view = await page(pc);
  await view.drop();
  await view.send("first");
  pc.post = async (post, init) => (pc.posts.length > 1 ? receipt(post) : silent(post, init));
  await view.back();
  await view.send("next");
  expect(view.texts()).toEqual(["next"]);
  await view.act(async () => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  });
  await view.back();
  expect(pc.posts.map((post) => post.text)).toEqual(["first", "first", "next"]);
  expect(pc.posts[1]!.sendId).toBe(pc.posts[0]!.sendId);
  expect(view.waiting()).toEqual([]);
  expect(view.reload.reloadHeld()).toBe(false);
});

it("the picture of a line whose bot is in the trash stays with its Not sent line, whoever else is open", async () => {
  const pc = computer();
  const a = await page(pc);
  await a.drop();
  await a.pick();
  await a.send("restore with picture");
  pc.bots = [other];
  const b = await page(pc);
  expect(b.waiting()).toEqual([]);
  expect(b.notSent()).toEqual(["restore with picture"]);
  expect(pc.files.size).toBe(1);
  await a.close();
  await b.drop();
  await b.back();
  expect(b.notSent()).toEqual(["restore with picture"]);
  expect(pc.files.size).toBe(1);
  await b.close();
  pc.bots = [bot, other];
  const c = await page(pc);
  await c.button("Retry");
  await c.settle();
  expect(pc.posts.map((post) => post.text)).toEqual(['restore with picture\n\n<attached-image path="C:/pc/photo-1.png" />']);
});

it("dismissing a Not sent line another window has sent again leaves it its picture", async () => {
  const { pc, view } = await stoppedGroup();
  pc.groups[0] = group;
  const b = await page(pc, { room: true });
  const uploading = pending<Response>();
  pc.upload = () => uploading.promise;
  await b.button("Retry");
  await b.settle();
  expect(pc.uploads).toHaveLength(1);
  expect(pc.files.size).toBe(1);
  await view.button("Dismiss failed message");
  await view.settle();
  expect(pc.files.size).toBe(1);
  await b.act(async () => uploading.resolve(picture("photo-1.png")));
  await b.settle();
  expect(pc.posts.map((post) => post.text)).toEqual(['second hold\n\n<attached-image path="C:/pc/photo-1.png" />']);
  expect(pc.files.size).toBe(0);
});

it("a waiting line goes out although the browser's storage has stopped working", async () => {
  const pc = computer();
  const disk = localStorage;
  let blocked = false;
  const storage = () => {
    if (blocked) throw new DOMException("site storage disabled", "SecurityError");
    return disk;
  };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage().getItem(key), setItem: (key: string, value: string) => storage().setItem(key, value),
    removeItem: (key: string) => storage().removeItem(key), key: (i: number) => storage().key(i), get length() { return storage().length; },
  });
  const view = await page(pc);
  await view.drop();
  await view.send("still here");
  blocked = true;
  await view.back();
  blocked = false;
  expect(pc.posts.map((post) => post.text)).toEqual(["still here"]);
});

it("a line taken back while its lost request is looked up is not sent again", async () => {
  const pc = computer();
  const a = await page(pc);
  await a.drop();
  await a.send("private instruction");
  const id = a.waiting()[0]!.sendId;
  const lookup = pending<Response>();
  pc.lookup = () => lookup.promise;
  pc.post = lost;
  await a.back();
  expect(pc.posts).toHaveLength(1);
  await a.cancel(id);
  expect(a.waiting()).toEqual([]);
  await a.act(async () => lookup.resolve(Response.json({ messages: [] })));
  await a.settle();
  expect(pc.posts).toHaveLength(1);
  expect(pc.deleted).toEqual([id]);
  expect(a.box.value).toBe("");
  expect(a.store().state.bots[0]!.busy).toBe(false);
});

it("a line taken back in a window that then closes is taken back by the one still open, before its next line", async () => {
  const pc = computer();
  pc.bots[0] = { ...bot, busy: true, activity: "working" };
  const { view, id } = await unanswered(pc, "do not run this");
  const b = await page(pc, { cold: true });
  await view.cancel(id);
  await view.close();
  await b.back();
  await b.send("the next task", true);
  expect(pc.order).toEqual(["send do not run this", "take back " + id, "send the next task"]);
  expect(b.waiting()).toEqual([]);
  expect(b.drafts.unconfirmedSends()).toEqual([]);
});

for (const reached of [false, true]) {
  it("Cancel in the chat takes a held line back for good, " + (reached ? "also once its request is on its way" : "while it waits"), async () => {
    const pc = computer();
    pc.bots[0] = { ...bot, busy: true, activity: "working" };
    const view = await page(pc);
    await view.drop();
    await view.send("never forward", true);
    const id = view.waiting()[0]!.sendId;
    pc.post = silent;
    if (reached) await view.back();
    expect(view.waiting()).toHaveLength(reached ? 0 : 1);
    await view.act(async () => view.store().dispatch({ type: "cancelQueued", botId: bot.id, threadId: bot.threadId, queueId: id }));
    await view.settle();
    expect(view.store().state.acceptedSends[bot.threadId] ?? []).toEqual([]);
    expect(pc.deleted).toEqual(reached ? [id] : []);
    await view.close();
    // the PC has started again and knows of no line that was taken back
    pc.bots[0] = bot;
    pc.posts.length = 0;
    await page(pc);
    expect(pc.posts).toEqual([]);
  });
}

it("without locks a line taken back in the window that wrote it is not sent by another that shows it", async () => {
  const pc = computer();
  const a = await page(pc, { locks: false });
  await a.drop();
  await a.send("do not deliver this");
  await a.send("deliver this");
  const b = await page(pc, { cold: true, locks: false });
  expect(b.texts()).toEqual(["do not deliver this", "deliver this"]);
  await a.cancel(a.waiting()[0]!.sendId);
  await a.close();
  await b.back();
  expect(pc.posts.map((post) => post.text)).toEqual(["deliver this"]);
  expect(b.waiting()).toEqual([]);
  expect(b.notSent()).toEqual([]);
  expect(b.box.value).toBe("");
});

it("no line waits for the answer to a line taken back", async () => {
  const pc = computer();
  pc.bots[0] = { ...bot, busy: true, activity: "working" };
  const { view, id } = await unanswered(pc, "take it back");
  await view.cancel(id);
  const answer = pending<Response>();
  pc.takeBack = () => answer.promise;
  await view.back();
  await view.send("next", true);
  await view.send("and another", true);
  expect(pc.order).toEqual(["send take it back", "take back " + id, "send next", "send and another"]);
  expect(view.waiting()).toEqual([]);
  await view.act(async () => answer.resolve(Response.json({ cancelled: true })));
  await view.settle();
  expect(view.drafts.unconfirmedSends()).toEqual([]);
});

it("the lines of a window that closed go out in the order they were written with those of the one still open", async () => {
  const pc = computer();
  const a = await page(pc);
  const b = await page(pc);
  await a.drop();
  await b.drop();
  await a.send("first");
  await b.send("second");
  await a.close();
  await b.back();
  expect(pc.posts.map((post) => post.text)).toEqual(["first", "second"]);
});

for (const refused of [false, true]) {
  it("the next line held for a group goes when the first one's picture is " + (refused ? "refused" : "taken back"), async () => {
    const pc = computer();
    pc.groups[0] = { ...group, working: true, busyBotId: bot.id };
    const view = await page(pc, { room: true });
    await view.drop();
    await view.pick();
    await view.send("picture", true);
    await view.send("next hold", true);
    const uploading = pending<Response>();
    pc.upload = () => uploading.promise;
    await view.back();
    await view.act(async () => view.store().dispatch({ type: "groupPatched", group: { ...group, working: false, busyBotId: null } }));
    await view.settle();
    expect(view.waiting()).toHaveLength(1);
    if (!refused) await view.cancel(view.waiting()[0]!.sendId);
    await view.act(async () => uploading.resolve(refused ? refusal() : picture("photo.png")));
    await view.settle();
    expect(pc.posts.map((post) => post.text)).toEqual(["next hold"]);
    expect(view.box.value).toBe(refused ? "picture" : "");
    expect(view.drafts.getRoomHolds(localStorage, roomDraft)).toEqual([]);
  });
}

it("two lines whose pictures are refused stay two lines, each with its own picture", async () => {
  const pc = computer();
  const view = await page(pc);
  await view.drop();
  await view.pick("a.png");
  await view.send("first");
  await view.pick("b.png");
  await view.send("second");
  pc.upload = async () => refusal();
  await view.back();
  const [notSent] = view.drafts.failedComposerSends(draft);
  expect(view.box.value).toBe("first");
  expect(view.drafts.getDraftAttachments(localStorage, draft)).toMatchObject([{ name: "a.png" }]);
  expect(view.notSent()).toEqual(["second"]);
  expect(notSent!.attachments).toMatchObject([{ name: "b.png" }]);
});

it("a refused picture leaves words alone that are in the box but did not fit in storage", async () => {
  const pc = computer();
  const quota = nearQuota();
  const view = await page(pc);
  await view.drop();
  await view.pick("a.png");
  await view.send("the picture");
  const answer = pending<Response>();
  pc.upload = () => answer.promise;
  await view.back();
  quota.fill();
  const words = "my next line, longer than the room that is left ".repeat(8);
  await view.type(words);
  expect(JSON.parse(localStorage.getItem("omb-drafts") ?? "{}")[draft]).toBeUndefined();
  expect(view.drafts.storedDraft(draft)).toBe(words);
  quota.free();
  await view.act(async () => answer.resolve(refusal()));
  await view.settle();
  expect(view.box.value).toBe(words);
  expect(view.notSent()).toEqual(["the picture"]);
  expect(view.drafts.failedComposerSends(draft)[0]!.attachments).toMatchObject([{ name: "a.png" }]);
});

it("after a reload a waiting line is there before the link is back, and a later one goes behind it", async () => {
  const pc = computer();
  const a = await page(pc);
  await a.drop();
  await a.send("waiting");
  await a.act(async () => { window.dispatchEvent(new Event("pagehide")); });
  await a.close();
  const b = await page(pc, { cold: true });
  expect(b.texts()).toEqual(["waiting"]);
  await b.back();
  await b.send("later");
  expect(pc.posts.map((post) => post.text)).toEqual(["waiting", "later"]);
});

it.each(["never answers", "refuses"] as const)("a window whose browser %s a lock request still sends a fresh line", async (outcome) => {
  const pc = computer();
  const a = await page(pc);
  await a.drop();
  await a.send("waiting");
  await a.close();
  const request = () => outcome === "refuses" ? Promise.reject(new DOMException("blocked", "SecurityError")) : new Promise(() => {});
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
  const b = await page(pc, { locks: false });
  expect(b.box).toBeTruthy();
  await b.send("typed now");
  expect(pc.posts.map((post) => post.text)).toEqual(["typed now"]);
});

it("a line whose lock could not be asked for is taken over when the link opens again", async () => {
  const pc = computer();
  const { view } = await unanswered(pc, "still mine");
  await view.close();
  const closeLocks = openWindowLocks();
  const request = navigator.locks.request.bind(navigator.locks);
  let asked = 0;
  Object.defineProperty(navigator, "locks", {
    value: { request: (...ask: Parameters<typeof request>) => (asked++ ? request(...ask) : Promise.reject(new DOMException("interrupted", "AbortError"))) },
    configurable: true,
  });
  pc.posts.length = 0;
  pc.post = async (post) => receipt(post);
  const b = await page(pc, { cold: true, locks: false });
  await b.back();
  await b.drop();
  await b.back();
  expect(pc.posts.map((post) => post.text)).toEqual(["still mine"]);
  expect(b.drafts.unconfirmedSends()).toEqual([]);
  closeLocks();
});

for (const again of [false, true]) {
  it("a queued line cancelled on the phone never goes out again from the window that sent it, " + (again ? "also while its request runs again" : "also when its receipt was lost"), async () => {
    const pc = computer();
    pc.bots[0] = { ...bot, busy: true, activity: "working" };
    const view = await page(pc);
    pc.post = silent;
    if (again) await view.drop();
    await view.send("not after all", true);
    if (again) await view.back();
    expect(pc.posts).toHaveLength(1);
    const { sendId, text } = pc.posts[0]!;
    await view.frame({ kind: "queue.cancelled", botId: bot.id, sends: [{ threadId: bot.threadId, queueId: "q1", sendId, text }] });
    expect(view.drafts.unconfirmedSends()).toEqual([]);
    await view.drop();
    expect(view.waiting()).toEqual([]);
    pc.post = async (post) => receipt(post);
    await view.back();
    await view.close();
    const next = await page(pc);
    expect(pc.posts).toHaveLength(1);
    expect([view.box.value, next.box.value, ...next.notSent()].filter(Boolean)).toEqual([]);
  });
}

it("Stop puts a queued line whose receipt was lost back in the box once, with its quote", async () => {
  const pc = computer();
  pc.bots[0] = { ...bot, busy: true, activity: "working", messages: [quoted] };
  const view = await page(pc, { replyTo: quoted });
  pc.post = silent;
  await view.send("say it later", true);
  const { sendId, text } = pc.posts[0]!;
  const send = { threadId: bot.threadId, queueId: "q1", sendId, text };
  const stopped = pending<Response>();
  pc.interrupt = () => stopped.promise;
  await view.act(async () => view.store().dispatch({ type: "interrupt", botId: bot.id }));
  await view.frame({ kind: "queue.cancelled", botId: bot.id, sends: [send] });
  await view.act(async () => stopped.resolve(Response.json({ ok: true, returned: [send] })));
  await view.settle();
  expect(view.box.value).toBe("say it later");
  expect(view.drafts.replyDraft(bot.threadId)).toBe(quoted.id);
  await view.drop();
  pc.post = async (post) => receipt(post);
  await view.back();
  expect(pc.posts).toHaveLength(1);
  expect(view.box.value).toBe("say it later");
});

for (const offline of [false, true]) {
  it("a line " + (offline ? "written offline" : "on its way") + " in a window that closes goes out at once from the one that stays open, before its next line", async () => {
    const pc = computer();
    const a = await page(pc);
    const b = await page(pc);
    pc.post = silent;
    if (offline) { await a.drop(); await b.drop(); }
    await a.send("draw the chart first");
    await storageChanged(a, b);
    pc.reachable = true;
    pc.posts.length = 0;
    pc.post = async (post) => receipt(post);
    await a.close();
    if (offline) await b.back();
    else await b.settle();
    expect(pc.posts.map((post) => post.text)).toEqual(["draw the chart first"]);
    await b.send("then print it");
    expect(pc.posts.map((post) => post.text)).toEqual(["draw the chart first", "then print it"]);
    expect(b.drafts.unconfirmedSends()).toEqual([]);
  });
}

it("a line of a window that closes while the PC is out of reach shows in the one that stays open, ahead of its next line", async () => {
  const pc = computer();
  const a = await page(pc);
  const b = await page(pc);
  pc.post = silent;
  await a.send("draw the chart first");
  await storageChanged(a, b);
  await b.drop();
  await a.close();
  await b.settle();
  expect(b.texts()).toEqual(["draw the chart first"]);
  await b.send("then print it");
  pc.posts.length = 0;
  pc.post = async (post) => receipt(post);
  await b.back();
  expect(pc.posts.map((post) => post.text)).toEqual(["draw the chart first", "then print it"]);
});

it("two lines of a window that closes go out from the one that stays open in the order they were written", async () => {
  const pc = computer();
  const a = await page(pc);
  const b = await page(pc);
  await a.drop();
  await b.drop();
  await a.send("first");
  await a.send("second");
  await storageChanged(a, b);
  pc.reachable = true;
  await a.close();
  await b.back();
  expect(pc.posts.map((post) => post.text)).toEqual(["first", "second"]);
});

it("a line its own window finished is not taken over by the one that waited for it", async () => {
  const pc = computer();
  const a = await page(pc);
  const b = await page(pc);
  const answer = pending<Response>();
  pc.post = () => answer.promise;
  await a.send("only once");
  await storageChanged(a, b);
  await a.act(async () => answer.resolve(receipt(pc.posts[0]!)));
  await a.settle();
  await a.close();
  await b.settle();
  expect(pc.posts).toHaveLength(1);
  expect(b.waiting()).toEqual([]);
});

/** Two tabs of a browser without locks, both with the same waiting line; the second still has no link. */
async function plainTabs(pc: ReturnType<typeof computer>, withPicture = false) {
  const a = await page(pc, { locks: false });
  await a.drop();
  if (withPicture) await a.pick();
  await a.send("not from any tab");
  await a.act(async () => { window.dispatchEvent(new Event("pagehide")); });
  const b = await page(pc, { cold: true, locks: false });
  await b.settle();
  expect(b.waiting()[0]?.sendId).toBe(a.waiting()[0]!.sendId);
  return { a, b, id: a.waiting()[0]!.sendId };
}

it("without locks, Cancel in one tab also stops the tab that wrote the line", async () => {
  const pc = computer();
  const { a, b, id } = await plainTabs(pc);
  await b.cancel(id);
  await b.close();
  await a.back();
  expect(pc.posts).toEqual([]);
  expect(a.waiting()).toEqual([]);
});

it("without locks, a line cancelled in one tab leaves the other at once", async () => {
  const pc = computer();
  const { a, b, id } = await plainTabs(pc);
  await b.cancel(id);
  await storageChanged(a, b);
  expect(a.waiting()).toEqual([]);
});

it("without locks, Cancel in one tab also stops the other while that one uploads the picture", async () => {
  const pc = computer();
  const { a, b, id } = await plainTabs(pc, true);
  const uploading = pending<Response>();
  pc.upload = () => uploading.promise;
  await b.back();
  expect(pc.uploads).toHaveLength(1);
  await a.cancel(id);
  await a.close();
  await b.act(async () => uploading.resolve(picture("photo-1.png")));
  await b.settle();
  expect(pc.posts).toEqual([]);
  expect(b.waiting()).toEqual([]);
});

it("without locks, Cancel in one tab reaches the PC although the other tab sent the line", async () => {
  const pc = computer();
  const { a, b, id } = await plainTabs(pc);
  pc.post = silent;
  await b.back();
  expect(pc.posts).toHaveLength(1);
  await a.cancel(id);
  await a.close();
  await storageChanged(b);
  expect(pc.deleted).toEqual([id]);
  pc.post = async (post) => receipt(post);
  await b.drop();
  await b.back();
  expect(pc.posts).toHaveLength(1);
  expect(b.drafts.unconfirmedSends()).toEqual([]);
});

it("without locks, a line is not taken for gone while storage cannot be read", async () => {
  const pc = computer();
  const block = switchStorage();
  const { a, b } = await plainTabs(pc);
  await a.close();
  block(true);
  await b.back();
  block(false);
  expect(pc.posts.map((post) => post.text)).toEqual(["not from any tab"]);
});

for (const closed of [false, true]) {
  it("a line cancelled while storage fails stays cancelled once storage works again" + (closed ? ", also after the page is closed" : ""), async () => {
    const pc = computer();
    const block = switchStorage();
    const view = await page(pc);
    await view.drop();
    await view.send("discard this note");
    block(true);
    await view.cancel(view.waiting()[0]!.sendId);
    block(false);
    let last = view;
    if (closed) {
      await view.act(async () => { window.dispatchEvent(new Event("pagehide")); });
      await view.close();
      last = await page(pc);
    } else await view.back();
    expect(pc.posts).toEqual([]);
    expect(last.waiting()).toEqual([]);
    expect(last.drafts.unconfirmedSends()).toEqual([]);
  });
}

it("a line cancelled while storage fails is not picked up by another window", async () => {
  const pc = computer();
  const block = switchStorage();
  const a = await page(pc);
  const b = await page(pc);
  await a.drop();
  await a.send("discard this note");
  block(true);
  await a.cancel(a.waiting()[0]!.sendId);
  block(false);
  await b.drop();
  await b.back();
  expect(pc.posts).toEqual([]);
  expect(b.waiting()).toEqual([]);
});

it("a line the PC may have, taken back while storage fails, is still taken back after a reload", async () => {
  const pc = computer();
  pc.bots[0] = { ...bot, busy: true, activity: "working" };
  const block = switchStorage();
  const { view, id } = await unanswered(pc, "do not run this");
  block(true);
  await view.cancel(id);
  block(false);
  await view.act(async () => { window.dispatchEvent(new Event("pagehide")); });
  await view.close();
  await page(pc);
  expect(pc.order).toEqual(["send do not run this", "take back " + id]);
});

for (const retried of [false, true]) {
  it("a refused line " + (retried ? "sent again by hand goes out" : "erased from the box stays erased") + ", although storage failed when the PC refused it", async () => {
    const pc = computer();
    const block = switchStorage();
    const view = await page(pc);
    const answer = pending<Response>();
    pc.post = async (post) => (pc.posts.length === 1 ? answer.promise : receipt(post));
    await view.send("one attempt only");
    block(true);
    await view.act(async () => answer.resolve(refusal()));
    await view.settle();
    block(false);
    expect(view.box.value).toBe("one attempt only");
    if (retried) await view.send("one attempt only");
    else await view.type("");
    await view.drop();
    await view.back();
    expect(pc.posts).toHaveLength(retried ? 2 : 1);
    expect(new Set(pc.posts.map((post) => post.sendId)).size).toBe(1);
    expect(view.drafts.unconfirmedSends()).toEqual([]);
  });
}

it("a line held for a busy group and cancelled while storage fails is not sent when the group is free", async () => {
  const pc = computer();
  pc.groups[0] = { ...group, working: true, busyBotId: bot.id };
  const block = switchStorage();
  const view = await page(pc, { room: true });
  await view.send("never mind", true);
  block(true);
  await view.act(async () => view.host.querySelector<HTMLElement>('button[aria-label="Stop this turn"]')!.click());
  await view.settle();
  block(false);
  await view.act(async () => { window.dispatchEvent(new Event("pagehide")); });
  await view.close();
  pc.groups[0] = group;
  await page(pc, { room: true });
  expect(pc.posts).toEqual([]);
});
