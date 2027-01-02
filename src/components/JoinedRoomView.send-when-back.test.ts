// @vitest-environment happy-dom
// A line sent in a group on another Wink while this one is out of reach: it waits in the chat, and goes out once, in order.
// Each page() is a fresh page load: new modules, same localStorage, same stored files.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { openWindowLocks, removeWindowLocks } from "@/lib/testing/window-locks";
import type { TeamRoom } from "@/lib/team-rooms";

type Source = { onopen: (() => void) | null; onerror: (() => void) | null; onmessage: ((event: { data: string; lastEventId: string }) => void) | null };
type Live = { source: Source | null };
type Asked<T> = { result: T; onsuccess: (() => void) | null };
type Body = { text: string; sendId: string; fileIds?: string[]; replyToId?: string };
const closers = new Set<() => Promise<void>>();
let wink: ReturnType<typeof computer>;
const group: TeamRoom = { id: "g1", threadId: "t1", name: "Harbor team", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [], hosted: { roomId: "r1" } };

function fileStore() {
  const files = new Map<string, File>();
  function request<T>(result: T) {
    const asked: Asked<T> = { result, onsuccess: null };
    queueMicrotask(() => asked.onsuccess?.());
    return asked;
  }
  const store = {
    put(file: File, id: string) { files.set(id, file); return request(id); },
    get: (id: string) => request(files.get(id)),
    delete(id: string) { files.delete(id); return request(undefined); },
  };
  vi.stubGlobal("indexedDB", { open: () => request({ transaction: () => ({ objectStore: () => store }) }) });
  return files;
}

/** This PC, with a host that keeps one line per sendId, as the real one does. */
function computer() {
  const kept = new Map<string, string>();
  const posts: string[] = [];
  const uploads: string[] = [];
  const pc = {
    link: "live", removed: false, outbox: [] as Array<Body & { at: number; failed?: true; full?: true }>,
    kept, posts, uploads, owner: false, working: false, asker: undefined as string | undefined, askers: undefined as string[] | undefined, stops: [] as number[], stored: fileStore(), reachable: true,
    answer: async (_body: Body, _signal?: AbortSignal | null): Promise<Response | void> => {},
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    if (init.signal?.aborted) throw init.signal.reason;
    if (!pc.reachable) throw new TypeError("Failed to fetch");
    const url = new URL(String(input), "http://wink");
    if (url.pathname === "/api/bots") return Response.json({ bots: [], groups: [], computerControl: {} });
    if (url.pathname === "/api/joined/rooms/r1/files" || url.pathname === "/api/rooms/r1/files") {
      uploads.push(url.searchParams.get("name")!);
      return Response.json({ file: { id: `file-${uploads.length}` } });
    }
    if (url.pathname === "/api/joined/rooms/r1/send" || url.pathname === "/api/rooms/r1/send") {
      const body: Body = JSON.parse(String(init.body));
      posts.push(body.text);
      const refused = await pc.answer(body, init.signal);
      if (refused) return refused;
      if (pc.link === "offline") {
        pc.outbox.push({ ...body, at: Date.now() });
        return Response.json({ sendId: body.sendId }, { status: 202 });
      }
      const first = kept.get(body.sendId);
      if (first !== undefined && first !== String(init.body)) return Response.json({ error: "another line" }, { status: 409 });
      kept.set(body.sendId, String(init.body));
      return Response.json({ entry: { id: body.sendId, text: body.text } });
    }
    if (url.pathname.startsWith("/api/joined/rooms/r1/outbox/")) {
      const line = pc.outbox.find((line) => line.sendId === url.pathname.split("/").at(-1))!;
      if (init.method === "DELETE") pc.outbox = pc.outbox.filter((each) => each !== line);
      if (init.method === "PATCH") line.text = JSON.parse(String(init.body)).text;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/joined/rooms/r1/stop") {
      pc.stops.push(JSON.parse(String(init.body)).seq);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/joined/rooms/r1") return Response.json({ room: {
      roomId: "r1", status: pc.removed ? "removed" : "joined", link: pc.link, outbox: pc.outbox, me: { id: "me", name: "Mina", host: pc.owner }, working: pc.working ? [{ id: "remote", since: 1, asker: pc.asker }] : [], askers: pc.askers, state: { roomName: "Harbor team", host: "Ada", people: [] },
      entries: [{ seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Ada" }, text: "hello" }], hasMore: false,
    } });
    return Response.json({}, { status: 404 });
  }));
  return pc;
}
const sentLines = () => [...wink.kept.values()].map((body): Body => JSON.parse(body));

async function page({ cold = false, hosted = false } = {}) {
  const closeLocks = openWindowLocks();
  vi.resetModules();
  const [{ act, createElement }, { createRoot }, { StoreProvider, useStore }, { JoinedRoomView }] = await Promise.all([
    import("react"), import("react-dom/client"), import("@/state/store"), import("./JoinedRoomView"),
  ]);
  const live: Live = { source: null };
  vi.stubGlobal("EventSource", class {
    onopen = null; onerror = null; onmessage = null;
    close = () => { if (live.source === this) live.source = null; };
    constructor() { live.source = this; }
  });
  let store!: ReturnType<typeof useStore>;
  const { TeamRoomView } = await import("./TeamRoomView");
  const Probe = () => {
    store = useStore();
    return hosted ? createElement(TeamRoomView, { group }) : createElement(JoinedRoomView, { roomId: "r1" });
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  const settle = () => act(async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); });
  const back = async () => {
    wink.reachable = true;
    await vi.waitFor(() => expect(live.source).toBeTruthy(), { timeout: 3200 });
    await act(async () => {
      live.source!.onopen!();
      live.source!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: Boolean(store.state.hydrated), cursor: "c1" }), lastEventId: "" });
    });
    await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
    await settle();
  };
  const drop = async () => {
    wink.reachable = false;
    await act(async () => live.source!.onerror!());
    await settle();
  };
  const close = async () => { await act(async () => root.unmount()); host.remove(); closeLocks(); closers.delete(close); };
  closers.add(close);
  if (!cold) await back();
  const box = () => host.querySelector("textarea")!;
  if (!cold) await vi.waitFor(() => expect(wink.removed ? host.querySelector('[data-team-room-phase="removed"]') : box()).toBeTruthy());
  const send = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })); });
    await settle();
  };
  const pick = async (name: string) => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(input, "files", { value: [new File(["abc"], name, { type: "text/plain" })], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  };
  /** The lines that wait, as the chat draws them. */
  const base = hosted ? "/api/rooms/r1" : "/api/joined/rooms/r1";
  const waiting = () => (store.state.acceptedSends[base] ?? []).filter((entry) => entry.waiting).map((entry) => entry.text);
  return { act, host, box, send, pick, back, drop, settle, close, waiting, store: () => store };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  wink = computer();
});
afterEach(async () => {
  for (const close of closers) await close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  removeWindowLocks();
});

it.each([true, false])("offers Stop for the host's work only on an owner seat (owner=%s)", async (owner) => {
  wink.owner = owner;
  wink.working = true;
  const view = await page();
  const stop = view.host.querySelector<HTMLButtonElement>("[data-orbit-composer-stop]");
  expect(Boolean(stop)).toBe(owner);
  if (stop) await view.act(async () => stop.click());
  expect(wink.stops).toEqual(owner ? [1] : []);
});

it("lets a teammate stop their own request to a remote bot", async () => {
  wink.working = true;
  wink.asker = "person:me";
  const view = await page();
  const stop = view.host.querySelector<HTMLButtonElement>("[data-orbit-composer-stop]");
  await view.act(async () => stop!.click());
  expect(wink.stops).toEqual([1]);
});

it.each([["me", "person:other"], ["other", "person:me"]])("offers Stop to whoever has something to stop, not to the one answered now (%s)", async (id, asker) => {
  Object.assign(wink, { working: true, asker, askers: [id] });
  const view = await page();
  expect(Boolean(view.host.querySelector("[data-orbit-composer-stop]"))).toBe(id === "me");
});

it.each(["me", "other"])("keeps Stop with whoever has queued asks while nothing runs between turns (%s)", async (id) => {
  Object.assign(wink, { working: false, askers: [id] });
  const view = await page();
  expect(Boolean(view.host.querySelector("[data-orbit-composer-stop]"))).toBe(id === "me");
});

it("says Reconnecting while this Wink is out of reach, and no more once it is back", async () => {
  const view = await page();
  expect(view.host.textContent).not.toContain("Reconnecting");
  await view.drop();
  await vi.waitFor(() => expect(view.host.querySelector('[role="status"]')?.textContent).toContain("Reconnecting"), { timeout: 3000 });
  await view.back();
  expect(view.host.textContent).not.toContain("Reconnecting");
});

it("shows the PC's waiting lines on a fresh page and lets their writer edit or cancel", async () => {
  wink.link = "offline";
  const view = await page();
  await view.send("first");
  await view.send("second");
  expect(view.box().value).toBe("");
  expect(view.host.querySelector('[role="log"]')!.textContent).toMatch(/hello.*first.*Sends next.*second/s);
  await view.close();
  const next = await page();
  const row = (id: string) => next.host.querySelector<HTMLElement>(`[data-mid="${id}"]`)!;
  const [first, second] = wink.outbox;
  await next.act(async () => row(first!.sendId).querySelector<HTMLButtonElement>('[aria-label="Edit message"]')!.click());
  const editor = row(first!.sendId).querySelector("textarea")!;
  await next.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "edited");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await next.act(async () => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(row(first!.sendId).textContent).toContain("edited");
  await next.act(async () => { row(second!.sendId).querySelector("[data-orbit-message]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
  await next.act(async () => document.querySelector<HTMLButtonElement>("[data-menu-cancel-queued]")!.click());
  expect(wink.outbox.map((line) => line.text)).toEqual(["edited"]);
  expect(row(second!.sendId)).toBeNull();
  expect(wink.posts).toEqual(["first", "second"]);
});

it("uses the waiting line's status when the group is full", async () => {
  wink.link = "offline";
  wink.outbox.push({ sendId: "mine", text: "the plan", at: Date.now(), full: true });
  const view = await page();
  expect(view.host.querySelector('[role="log"]')!.textContent).toContain("the plan");
  expect(view.host.textContent).toContain("This group has hit its limit for now. Try again later.");
  expect(view.host.textContent).not.toContain("Sends next");
});

it("keeps a removed person's words visible as Not sent", async () => {
  wink.removed = true;
  wink.outbox.push({ sendId: "mine", text: "the plan", at: Date.now(), failed: true });
  const view = await page();
  expect(view.host.querySelector('[role="log"]')!.textContent).toContain("Not sent: “the plan”");
  expect(view.host.textContent).toContain("You're no longer in this group.");
  expect(view.box()).toBeNull();
  expect(wink.posts).toEqual([]);
});

it("lines sent meanwhile wait in the chat, then go out once and in order", async () => {
  const view = await page();
  await view.drop();
  await view.send("one");
  await view.send("two");
  expect(wink.posts).toEqual([]);
  expect(view.waiting()).toEqual(["one", "two"]);
  expect(view.host.querySelector('[role="log"]')!.textContent).toMatch(/hello.*one.*Sends next.*two/s);
  expect(view.box().value).toBe("");
  await view.back();
  await vi.waitFor(() => expect(wink.posts).toEqual(["one", "two"]));
  await view.settle();
  expect(sentLines().map((line) => line.text)).toEqual(["one", "two"]);
  expect(view.waiting()).toEqual([]);
  expect(localStorage.getItem("omb-failed-sends") ?? "{}").not.toContain("one");
});

it("a waiting line taken back in the chat is never sent", async () => {
  const view = await page();
  await view.drop();
  await view.send("one");
  await view.send("two");
  const first = view.store().state.acceptedSends["/api/joined/rooms/r1"]![0]!;
  await view.act(async () => view.store().dispatch({ type: "cancelWaiting", threadId: "/api/joined/rooms/r1", sendId: first.sendId }));
  expect(view.waiting()).toEqual(["two"]);
  await view.back();
  await vi.waitFor(() => expect(wink.posts).toEqual(["two"]));
});

it.each([false, true])("a line and its file wait through a reload, and go out as one message (hosted=%s)", async (hosted) => {
  const view = await page({ hosted });
  await view.drop();
  await view.pick("plan.txt");
  expect(view.host.querySelector("[data-attachment-tray]")?.textContent).toContain("Sends next");
  await view.send("the plan");
  await view.send("after it");
  expect(view.host.querySelector('[role="log"]')!.textContent).toContain("plan.txt");
  await view.close();
  const next = await page({ cold: true, hosted });
  expect(next.waiting()).toHaveLength(2);
  expect(wink.uploads).toEqual([]);
  await next.back();
  await vi.waitFor(() => expect(wink.posts).toEqual(["the plan", "after it"]));
  await next.settle();
  expect(wink.uploads).toEqual(["plan.txt"]);
  expect(sentLines()[0]).toMatchObject({ text: "the plan", fileIds: ["file-1"] });
  expect(wink.stored.size).toBe(0);
  await next.close();
  await page({ hosted });
  expect(wink.posts).toHaveLength(2);
});

it("a line on its way when the link is lost waits too, and is not a second line", async () => {
  const view = await page();
  await view.pick("plan.txt");
  wink.answer = async (body, signal) => {
    wink.kept.set(body.sendId, JSON.stringify({ text: body.text, sendId: body.sendId, fileIds: body.fileIds }));
    await new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
  };
  await view.send("one");
  expect(wink.posts).toEqual(["one"]);
  await view.drop();
  await vi.waitFor(() => expect(view.waiting()).toHaveLength(1));
  await view.send("two");
  wink.answer = async () => {};
  await view.back();
  await vi.waitFor(() => expect(wink.posts).toEqual(["one", "one", "two"]));
  await view.settle();
  expect(sentLines().map((line) => line.text)).toEqual(["one", "two"]);
  expect(wink.uploads).toEqual(["plan.txt"]);
  expect(view.waiting()).toEqual([]);
  expect(view.box().value).toBe("");
});

it("a waiting line the group refuses comes back to the box with its file, and the next one still goes", async () => {
  const view = await page();
  await view.drop();
  await view.pick("plan.txt");
  await view.send("one");
  await view.send("two");
  wink.answer = async (body) => (body.text === "one" ? Response.json({ error: "unavailable" }, { status: 503 }) : undefined);
  await view.back();
  await vi.waitFor(() => expect(wink.posts).toEqual(["one", "two"]));
  await view.settle();
  expect(view.waiting()).toEqual([]);
  expect(view.box().value).toBe("one");
  expect(sentLines().map((line) => line.text)).toEqual(["two"]);
  wink.answer = async () => {};
  await view.send("one");
  await vi.waitFor(() => expect(sentLines().map((line) => line.text)).toEqual(["two", "one"]));
  expect(sentLines()[1]!.fileIds).toEqual(["file-1"]);
});
