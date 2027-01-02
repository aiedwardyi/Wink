// @vitest-environment happy-dom
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { createBotChatRoutes } from "../../server/bot-chat-routes.ts";
import { modelPickPatch } from "../../server/pending-model.ts";
import { SendSequencer } from "../../server/send-idempotency.ts";
import { _resetSteerQueue, drainSteeredMessages, waitingSends } from "../../server/steer-queue.ts";
import { Store } from "../../server/store.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type Group, type InstanceInfo } from "@/state/store";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.last = this; }
}

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(room = false, steering = true, coarse = false, locale = "en", interruptOnSend = false) {
  localStorage.setItem("omb-locale", locale);
  const bot: Bot = {
    id: "helper", threadId: "thread-helper", name: "Helper", title: "", description: "",
    notifications: false, color: "blue", unread: false, busy: true, activity: "working",
    modelSelection: { instanceId: "inst", model: "m" }, messages: [],
  };
  const group: Group = {
    id: "room", threadId: "thread-room", name: "Room", memberIds: [bot.id],
    defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false,
    createdAt: 1, setupCompletedAt: 1, working: true, busyBotId: bot.id, messages: [],
  };
  const posts: Array<{ path: string; body: Record<string, string> }> = [];
  const deletes: string[] = [];
  let store: ReturnType<typeof useStore>;
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("requestIdleCallback", (wake: () => void) => { queueMicrotask(wake); return 1; });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [group], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{
      instanceId: "inst", displayName: "Fake", driverKind: "fake", capabilities: { queueing: steering, interruptOnSend },
      snapshot: { state: "available", authenticated: true },
      models: { options: [{ id: "m", label: "Fake" }] },
    }] });
    if (init?.method === "DELETE") {
      deletes.push(path);
      return Response.json({ cancelled: true });
    }
    if (init?.method === "POST" && path.endsWith("/messages")) {
      const body = JSON.parse(String(init.body));
      posts.push({ path, body });
      if (body.deliver === "after" || (!room && !steering)) return Response.json({ queued: true, turnModel: bot.modelSelection, queueId: body.queueId ?? `queue-${posts.length}`, threadId: bot.threadId, actedAt: body.actedAt, sentAfterId: body.sentAfterId });
      return Response.json({ threadId: room ? group.threadId : bot.threadId, message: {
        id: `message-${posts.length}`, at: Date.now(), role: "user", kind: "text", text: body.text,
        sendId: body.sendId, queueId: body.queueId, steered: !room, actedAt: body.actedAt, sendSeq: body.sendSeq, sentAfterId: body.sentAfterId,
      } });
    }
    return Response.json({}, { status: 404 });
  }));
  function View() {
    store = useStore();
    return room
      ? createElement(GroupView, { group: store.state.groups[0] ?? group })
      : createElement(ChatView, { bot: store.state.bots[0] ?? bot });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(View)))));
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => FakeEventSource.last.onopen!());
  await act(async () => FakeEventSource.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "q:1" }), lastEventId: "q:1" }));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(store!.state.instances).toHaveLength(1);
  });
  const send = async (text: string, after = true) => {
    const box = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (coarse && !after) {
      const button = host.querySelector<HTMLButtonElement>("button[aria-label^='Send'], button[aria-label^='Tap to send']");
      return act(async () => button!.click());
    }
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 13, ctrlKey: after, bubbles: true, cancelable: true,
    })));
  };
  const row = (text: string) => [...host.querySelectorAll("[data-orbit-message='user']")].find((el) => el.textContent?.includes(text))!;
  const open = async (text: string) => {
    const el = row(text);
    expect(el).toBeTruthy();
    if (!coarse) {
      await act(async () => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })));
    } else {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(start, "touches", { value: [{ clientX: 100, clientY: 100 }] });
      await act(async () => el.dispatchEvent(start));
      await act(async () => vi.advanceTimersByTime(500));
      const end = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(end, "touches", { value: [] });
      await act(async () => el.dispatchEvent(end));
      vi.useRealTimers();
    }
    expect(document.querySelector("[data-message-menu]")).not.toBeNull();
  };
  const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
  const emit = (frame: object) => act(async () => {
    FakeEventSource.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "q:9" });
  });
  // Reply actually running: dispatch announced the turn, then startTurn claimed it.
  const running = async () => {
    await emit({ kind: "turn.dispatch", threadId: "thread-helper", createdAt: "2026-01-01T00:00:00.000Z" });
    await emit({ kind: "runtime", event: {
      type: "turn.started", threadId: "thread-helper", turnId: "turn1", createdAt: new Date().toISOString(),
    } });
  };
  const idle = () => act(async () => {
    if (room) store!.dispatch({ type: "groupPatched", group: { id: group.id, working: false, busyBotId: undefined } });
    else store!.dispatch({ type: "botPatched", bot: { ...bot, busy: false, activity: "idle" } });
  });
  return { host, posts, deletes, send, open, click, idle, emit, running, store: () => store! };
}

describe("queued message menu", () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])("allows a sync hold without steering, touch=%s interrupt=%s", async (touch, interrupt) => {
    const ui = await mount(false, false, touch, "en", interrupt);
    const held = { threadId: "thread-helper", queueId: "queue-from-sync", sendId: "send-sync-hold-0001", text: "sync line" };
    await act(async () => ui.store().dispatch({ type: "pendingQueued", ...held, reason: "sync" }));
    await ui.running();
    await ui.open(held.text);
    await ui.click("[data-menu-send-now]");
    expect(ui.posts).toMatchObject([{ path: "/api/bots/helper/messages", body: held }]);
    expect(ui.posts[0].body.deliver).toBeUndefined();
    expect(ui.store().state.pendingQueued[held.threadId]).toMatchObject([{ queueId: held.queueId }]);
  });

  it.each([false, true])("keeps a sync hold after Send now fails without engine support, touch=%s", async touch => {
    const ui = await mount(false, false, touch);
    const held = { threadId: "thread-helper", queueId: "queue-from-sync", sendId: "send-sync-hold-0001", text: "sync line" };
    await act(async () => ui.store().dispatch({ type: "pendingQueued", ...held, reason: "sync" }));
    await ui.running();
    const served = globalThis.fetch;
    const post = vi.fn(() => Response.json({ error: "Unavailable" }, { status: 409 }));
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      init?.method === "POST" && String(url).endsWith("/messages") ? post() : served(url, init));
    await ui.open(held.text);
    await ui.click("[data-menu-send-now]");
    expect(post).toHaveBeenCalledOnce();
    expect(ui.store().state.pendingQueued[held.threadId]).toMatchObject([{
      queueId: held.queueId, sendId: held.sendId, text: held.text, reason: "sync",
    }]);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])("checks busy Send now support without steering, touch=%s interrupt=%s", async (touch, interrupt) => {
    const ui = await mount(false, false, touch, "en", interrupt);
    await ui.running();
    await ui.send("busy line", false);
    expect(ui.posts[0].body).toMatchObject({ text: "busy line", sendId: expect.any(String) });
    expect(ui.posts[0].body.deliver).toBeUndefined();
    expect(ui.posts[0].body.queueId).toBeUndefined();
    await ui.open("busy line");
    if (!interrupt) {
      expect([...document.querySelectorAll("[data-message-menu] button")].map(el => el.textContent)).toEqual(["Cancel", "Copy"]);
      await act(async () => ui.store().dispatch({ type: "sendQueuedNow", botId: "helper", threadId: "thread-helper", queueId: "queue-1" }));
      expect(ui.posts).toHaveLength(1);
      expect(ui.store().state.pendingQueued["thread-helper"]).toMatchObject([{ queueId: "queue-1" }]);
      return;
    }
    expect([...document.querySelectorAll("[data-message-menu] button")].map(el => el.textContent)).toEqual(["Send now", "Cancel", "Copy"]);
    await ui.click("[data-menu-send-now]");
    expect(ui.posts[1]).toMatchObject({ path: "/api/bots/helper/messages", body: {
      text: "busy line", threadId: "thread-helper", sendId: ui.posts[0].body.sendId, queueId: "queue-1",
    } });
    expect(ui.posts[1].body.deliver).toBeUndefined();
    expect(ui.store().state.pendingQueued["thread-helper"]).toMatchObject([{ queueId: "queue-1" }]);
  });

  it.each([
    [false, true, false], [false, true, true], [false, false, false],
    [false, false, true], [true, true, false], [true, true, true], [true, false, false],
  ])("offers Enter's choices: room=%s steering=%s touch=%s", async (room, steering, touch) => {
    const ui = await mount(room, steering, touch);
    await ui.send("held");
    if (!room) await ui.running();
    await ui.open("held");
    const labels = [...document.querySelectorAll("[data-message-menu] button")].map((el) => el.textContent);
    expect(labels).toEqual(steering ? ["Send now", "Cancel", "Copy"] : ["Cancel", "Copy"]);
  });

  it.each([false, true])("translates the queued menu, room=%s", async (room) => {
    const ui = await mount(room, true, false, "ko");
    await ui.send("held");
    if (!room) await ui.running();
    await ui.open("held");
    expect([...document.querySelectorAll("[data-message-menu] button")].map((el) => el.textContent))
      .toEqual(["지금 보내기", "취소", "복사"]);
  });

  it("offers Send now only once this chat has a turn to join, not while the bot works in a room", async () => {
    const ui = await mount();
    await ui.send("held");
    await ui.open("held");
    expect([...document.querySelectorAll("[data-message-menu] button")].map((el) => el.textContent))
      .toEqual(["Cancel", "Copy"]);
    await ui.running();
    await ui.open("held");
    expect([...document.querySelectorAll("[data-message-menu] button")].map((el) => el.textContent))
      .toEqual(["Send now", "Cancel", "Copy"]);
  });

  it("hides Send now while the turn still prepares, shows it once the reply runs", async () => {
    const ui = await mount();
    await ui.send("held");
    await ui.emit({ kind: "turn.dispatch", threadId: "thread-helper", createdAt: "2026-01-01T00:00:00.000Z" });
    await ui.open("held");
    expect([...document.querySelectorAll("[data-message-menu] button")].map((el) => el.textContent))
      .toEqual(["Cancel", "Copy"]);
    await ui.emit({ kind: "runtime", event: {
      type: "turn.started", threadId: "thread-helper", turnId: "turn1", createdAt: new Date().toISOString(),
    } });
    await ui.open("held");
    expect([...document.querySelectorAll("[data-message-menu] button")].map((el) => el.textContent))
      .toEqual(["Send now", "Cancel", "Copy"]);
  });

  it.each([false, true])("gives a waiting line its new words in place, touch=%s", async (touch) => {
    const ui = await mount(false, true, touch);
    await ui.send("tihs");
    await ui.running();
    const served = globalThis.fetch;
    const edits: Array<[string, unknown]> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/edit")) return served(url, init);
      const { text } = JSON.parse(String(init?.body));
      edits.push([String(url), { text }]);
      const queued = ui.store().state.pendingQueued["thread-helper"]!.map((line) => ({ ...line, text }));
      FakeEventSource.last.onmessage!({ data: JSON.stringify({ kind: "queue.waiting", threadId: "thread-helper", queued }), lastEventId: "q:9" });
      return Response.json({ ok: true, queued: true }, { status: 202 });
    });
    await ui.click("[data-orbit-message='user'] button[aria-label='Edit message']");
    const box = ui.host.querySelector<HTMLTextAreaElement>(".bg-bubble-user textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "this");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...box.parentElement!.querySelectorAll("button")].find((button) => button.textContent === "Send")!.click());
    expect(edits).toEqual([["/api/bots/helper/messages/queue-1/edit", { text: "this" }]]);
    expect(ui.store().state.pendingQueued["thread-helper"]).toMatchObject([{ queueId: "queue-1", text: "this" }]);
    expect(ui.host.querySelector("[data-orbit-message='user']")!.textContent).toContain("this");
  });

  it.each([
    ["goes out", false, { queueId: "queue-1" }],
    ["goes out", true, { queueId: "queue-1" }],
    ["joins the running reply from another window", false, { steered: true }],
    ["joins the running reply from another window", true, { steered: true }],
  ])("keeps the words typed into a waiting line's editor when the line %s, touch=%s", async (_how, touch, landed) => {
    const ui = await mount(false, true, touch);
    await ui.send("tihs");
    await ui.running();
    const served = globalThis.fetch;
    const edits: Array<[string, unknown]> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/edit")) return served(url, init);
      edits.push([String(url), JSON.parse(String(init?.body))]);
      return Response.json({ ok: true }, { status: 202 });
    });
    const editor = () => ui.host.querySelector<HTMLTextAreaElement>(".bg-bubble-user textarea");
    await ui.click("[data-orbit-message='user'] button[aria-label='Edit message']");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), "this one");
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    editor()!.setSelectionRange(2, 4);
    await ui.emit({ kind: "message", threadId: "thread-helper", message: { id: "sent-1", at: Date.now(), role: "user", kind: "text", text: "tihs", sendId: ui.posts[0].body.sendId, ...landed } });
    expect([editor()?.value, editor()?.selectionStart, editor()?.selectionEnd]).toEqual(["this one", 2, 4]);
    expect(document.activeElement).toBe(editor());
    expect(ui.store().state.pendingQueued["thread-helper"] ?? []).toEqual([]);
    await act(async () => [...editor()!.parentElement!.querySelectorAll("button")].find((button) => button.textContent === "Send")!.click());
    expect(edits).toEqual([["/api/bots/helper/messages/sent-1/edit", { text: "this one" }]]);
    expect(editor()).toBeNull();
  });

  const type = (box: HTMLTextAreaElement, text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const openedLine = async () => {
    const ui = await mount();
    await ui.send("tihs");
    await ui.running();
    await ui.click("[data-orbit-message='user'] button[aria-label='Edit message']");
    return {
      ...ui,
      line: { threadId: "thread-helper", queueId: "queue-1", sendId: ui.posts[0].body.sendId, text: "tihs" },
      editor: () => ui.host.querySelector<HTMLTextAreaElement>(".bg-bubble-user textarea"),
      box: () => [...ui.host.querySelectorAll("textarea")].at(-1)!,
    };
  };

  it.each([
    ["an empty box", "", "this one", "this one"],
    ["a box in use", "already here", "this one", "this one\n\nalready here"],
    ["the box only when they were changed", "", "tihs", ""],
  ])("puts the words typed over a line another screen takes back in %s", async (_where, held, typed, after) => {
    const ui = await openedLine();
    await type(ui.box(), held);
    await type(ui.editor()!, typed);
    await ui.emit({ kind: "queue.cancelled", botId: "helper", sends: [ui.line] });
    expect(ui.editor()).toBeNull();
    expect(ui.box().value).toBe(after);
  });

  it("gives back a line and the words typed over it when Stop is pressed here", async () => {
    const ui = await openedLine();
    const served = globalThis.fetch;
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      String(url).endsWith("/interrupt") ? new Promise<Response>((resolve) => { answer = resolve; }) : served(url, init));
    await type(ui.editor()!, "this one");
    await ui.click('button[aria-label="Stop this turn"]');
    await act(async () => {
      FakeEventSource.last.onmessage!({ data: JSON.stringify({ kind: "queue.cancelled", botId: "helper", sends: [ui.line] }), lastEventId: "q:10" });
      answer(Response.json({ stopped: true, returned: [ui.line] }));
      await vi.waitFor(() => expect(localStorage.getItem("omb-drafts")).toContain("tihs"));
    });
    expect(ui.editor()).toBeNull();
    expect(ui.box().value).toBe("tihs\n\nthis one");
  });

  it("keeps a paste marked on its way from a line's editor to the box", async () => {
    const ui = await openedLine();
    await act(async () => ui.editor()!.dispatchEvent(Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => "their page" } })));
    await type(ui.editor()!, "tihs their page");
    await ui.emit({ kind: "queue.cancelled", botId: "helper", sends: [ui.line] });
    await ui.send("tihs their page", false);
    expect(ui.posts.at(-1)!.body).toMatchObject({ text: "tihs their page", pasted: [[5, 15]] });
  });

  it.each(["here", "in another window"])("keeps the paste a waiting line sent %s came with marked on its way from the editor to the box", async (where) => {
    const ui = await mount();
    const line = { threadId: "thread-helper", queueId: "queue-1", sendId: "send_1234567890123456", text: "Sum up Public note", pasted: [[7, 18]] };
    if (where === "here") {
      await act(async () => ui.host.querySelector("textarea")!.dispatchEvent(Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { files: [], getData: () => "Public note" } })));
      await ui.send(line.text);
      expect(ui.posts[0].body).toMatchObject({ pasted: line.pasted });
    } else await ui.emit({ kind: "queue.waiting", botId: "helper", threadId: "thread-helper", queued: [line] });
    await ui.running();
    await ui.click("[data-orbit-message='user'] button[aria-label='Edit message']");
    await type(ui.host.querySelector<HTMLTextAreaElement>(".bg-bubble-user textarea")!, "Sum up Team note");
    await ui.emit({ kind: "queue.cancelled", botId: "helper", sends: [line] });
    await ui.send("Sum up Team note", false);
    expect(ui.posts.at(-1)!.body).toMatchObject({ text: "Sum up Team note", pasted: [[12, 16]] });
  });

  it("gives a waiting line back with its paste marked when Stop catches its Send now", async () => {
    const ui = await mount();
    await ui.idle();
    const line = { queueId: "queue-1", sendId: "send_1234567890123456", text: "Sum up Public note", pasted: [[7, 18]], reason: "sync" };
    await ui.emit({ kind: "queue.waiting", botId: "helper", threadId: "thread-helper", queued: [line] });
    const served = globalThis.fetch;
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      init?.method === "DELETE" ? Response.json({ cancelled: true, send: line })
        : String(url).endsWith("/messages") ? new Promise<Response>((resolve) => { answer = resolve; }) : served(url, init));
    await ui.open(line.text);
    await ui.click("[data-menu-send-now]");
    await ui.click('button[aria-label="Stop this turn"]');
    await act(async () => answer(Response.json({ cancelled: true })));
    vi.stubGlobal("fetch", served);
    await ui.send(line.text, false);
    expect(ui.posts.at(-1)!.body).toMatchObject({ text: line.text, pasted: line.pasted });
  });

  it("leaves the message box in use when the edited line goes out", async () => {
    const ui = await mount();
    await ui.send("tihs");
    await ui.running();
    await ui.click("[data-orbit-message='user'] button[aria-label='Edit message']");
    const box = [...ui.host.querySelectorAll("textarea")].at(-1)!;
    box.focus();
    await ui.emit({ kind: "message", threadId: "thread-helper", message: { id: "sent-1", at: Date.now(), role: "user", kind: "text", text: "tihs", sendId: ui.posts[0].body.sendId, queueId: "queue-1" } });
    expect(ui.host.querySelector(".bg-bubble-user textarea")).not.toBeNull();
    expect(document.activeElement).toBe(box);
    await act(async () => [...ui.host.querySelectorAll<HTMLElement>(".bg-bubble-user button")].find((button) => button.textContent === "Cancel")!.click());
    expect(ui.host.querySelector(".bg-bubble-user textarea")).toBeNull();
  });

  it("promotes a long-pressed phone bubble through the same message POST", async () => {
    const ui = await mount(false, true, true);
    await ui.send("held");
    await ui.running();
    await ui.open("held");
    await ui.click("[data-menu-send-now]");
    expect(ui.posts[1]).toMatchObject({ path: "/api/bots/helper/messages", body: {
      text: "held", threadId: "thread-helper", sendId: ui.posts[0].body.sendId, queueId: "queue-1",
    } });
    expect(ui.posts[1].body.deliver).toBeUndefined();
  });

  it("promotes only the second Enter by right-click while the next model waits", async () => {
    const ui = await mount(false, false, false, "en", true);
    await ui.running();
    await ui.send("first line", false);
    await act(async () => ui.store().dispatch({ type: "botPatched", bot: {
      ...ui.store().state.bots[0], pendingModelSelection: { instanceId: "other", model: "next" },
    } }));
    await ui.send("second line", false);
    expect(ui.posts.map(post => post.body.queueId)).toEqual([undefined, undefined]);
    await ui.open("second line");
    await ui.click("[data-menu-send-now]");
    expect(ui.posts).toHaveLength(3);
    expect(ui.posts[2].body).toMatchObject({ text: "second line", sendId: ui.posts[1].body.sendId, queueId: "queue-2" });
    expect(ui.store().state.pendingQueued["thread-helper"].map(row => row.queueId)).toEqual(["queue-1", "queue-2"]);
  });

  it("promotes through Enter's POST with the original send identity", async () => {
    const ui = await mount();
    await ui.send("Enter path", false);
    await ui.send("held");
    const queued = ui.posts[1]!;
    expect(queued.body.sentAfterId).toBe("message-1");
    await ui.emit({ kind: "message", threadId: "thread-helper", message: {
      id: "later-reply", parentId: "message-1", at: Date.now(), role: "bot", kind: "text", text: "reply arrived while held",
    } });
    await ui.running();
    const box = ui.host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "unsent draft");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await ui.open("held");
    await ui.click("[data-menu-send-now]");
    expect(box.value).toBe("unsent draft");
    expect(ui.posts[2]).toEqual({ path: ui.posts[0]!.path, body: {
      text: "held", threadId: "thread-helper", sendId: queued.body.sendId, queueId: "queue-2", dispatchKey: "2026-01-01T00:00:00.000Z", actedAt: queued.body.actedAt, sendSeq: queued.body.sendSeq, sentAfterId: queued.body.sentAfterId, locale: "en",
    } });
    expect(ui.deletes).toEqual([]);
    expect(ui.store().state.pendingQueued["thread-helper"] ?? []).toEqual([]);
  });

  it("retries Send now for the dispatch shown at the click and uses the next one on a fresh click", async () => {
    const ui = await mount(false, false, false, "en", true);
    await ui.running();
    await ui.send("held");
    const served = globalThis.fetch;
    const keys: string[] = [];
    let fail!: () => void;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).endsWith("/messages")) {
        keys.push(JSON.parse(String(init.body)).dispatchKey);
        if (keys.length === 1) return new Promise<Response>((_, reject) => {
          fail = () => reject(new TypeError("connection lost"));
        });
      }
      return served(url, init);
    });
    await ui.open("held");
    await ui.click("[data-menu-send-now]");
    const next = new Date().toISOString();
    await ui.emit({ kind: "turn.dispatch", threadId: "thread-helper", createdAt: next });
    await ui.emit({ kind: "runtime", event: {
      type: "turn.started", threadId: "thread-helper", turnId: "turn2", createdAt: next,
    } });
    await act(async () => fail());
    expect(keys).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
    await ui.open("held");
    await ui.click("[data-menu-send-now]");
    expect(keys[2]).toBe(next);
  });

  it("labels each local hold only after the picker moves to another model", async () => {
    const ui = await mount(false, true, false, "ko");
    await ui.send("first");
    await ui.send("second");
    const rows = () => [...ui.host.querySelectorAll("[data-orbit-message='user']")].map(row => row.textContent);
    expect(rows()).toHaveLength(2);
    expect(rows().join("")).not.toContain("Fake");
    const bot = ui.store().state.bots[0]!;
    await act(async () => ui.store().dispatch({
      type: "botPatched", bot: { ...bot, pendingModelSelection: { instanceId: "inst", model: "other" } },
    }));
    expect(rows()[0]).toContain("Fake · 다음 순서로 보내요");
    expect(rows()[1]).toContain("Fake");
    expect(rows()[1]).not.toContain("다음 순서로 보내요");
  });

  it("shows a plain hold as waiting when Send now has to wait through compaction", async () => {
    const ui = await mount();
    await ui.running();
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST" || !String(url).endsWith("/messages")) return served(url, init);
      const { threadId, queueId } = JSON.parse(String(init.body));
      return Response.json({ queued: true, queueId: "queue-1", threadId, waited: !!queueId });
    }));
    await ui.send("plain", false);
    expect(ui.host.textContent).not.toContain("Sends next");
    await ui.open("plain");
    await ui.click("[data-menu-send-now]");
    expect(ui.host.textContent).toContain("Sends next");
    await ui.open("plain");
    await ui.click("[data-menu-cancel-queued]");
    expect(ui.store().state.pendingQueued["thread-helper"] ?? []).toEqual([]);
  });

  it.each([false, true])("keeps one bubble when the drain beats the promotion receipt, drained=%s", async (drained) => {
    const ui = await mount();
    await ui.send("held");
    await ui.running();
    const served = globalThis.fetch;
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && JSON.parse(String(init.body)).queueId) {
        return new Promise<Response>((resolve) => { finish = resolve; });
      }
      return served(url, init);
    }));
    await ui.open("held");
    await ui.click("[data-menu-send-now]");
    expect(ui.host.querySelectorAll("[data-orbit-message='user']")).toHaveLength(1);
    if (drained) await ui.emit({ kind: "message", threadId: "thread-helper", message: {
      id: "drained", role: "user", kind: "text", text: "held", at: Date.now(), queueId: "queue-1", sendId: ui.posts[0].body.sendId,
    } });
    await act(async () => finish(Response.json({ queued: true, queueId: "queue-1", threadId: "thread-helper" })));
    expect(ui.store().state.pendingQueued["thread-helper"] ?? []).toHaveLength(drained ? 0 : 1);
    expect(ui.host.querySelectorAll("[data-orbit-message='user']")).toHaveLength(1);
  });

  it.each([false, true])("cancels only the selected hold without sending, room=%s", async (room) => {
    const ui = await mount(room);
    await ui.send("first");
    await ui.send("second");
    await ui.send("third");
    await ui.open("second");
    await ui.click("[data-menu-cancel-queued]");
    expect(ui.posts).toHaveLength(room ? 0 : 3);
    expect(ui.host.textContent).not.toContain("second");
    expect(ui.host.textContent!.indexOf("first")).toBeLessThan(ui.host.textContent!.indexOf("third"));
    expect(ui.deletes).toEqual(room ? [] : ["/api/bots/helper/queue/queue-2"]);
  });

  it.each([false, true])("places queued bubbles above the active working row, room=%s", async (room) => {
    const ui = await mount(room, true);
    if (room) {
      await ui.emit({ kind: "runtime", event: {
        type: "turn.started", threadId: "thread-room", turnId: "turn-order", createdAt: new Date().toISOString(),
      } });
    } else {
      await act(async () => ui.store().dispatch({ type: "groupPatched", group: { id: "room", working: false, busyBotId: undefined } }));
      await ui.running();
    }
    await ui.send("first held");
    await ui.send("second held");
    const log = ui.host.querySelector("[role='log']")!;
    const rows = [...log.querySelectorAll("[data-orbit-message='user']")];
    const presences = [...log.querySelectorAll(".turn-presence")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Sends next");
    expect(presences.length).toBeGreaterThan(0);
    for (const queuedRow of rows) {
      for (const presence of presences) {
        expect(queuedRow.compareDocumentPosition(presence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    }
  });

  it("shows a room hold as the 1:1 queued bubble", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T12:00:00"));
    const chat = await mount(false, false);
    await chat.send("held");
    chat.host.querySelector("button[aria-label='Edit message']")!.remove();
    const oneToOne = chat.host.querySelector("[data-orbit-message='user']")!.outerHTML;
    await unmount?.();
    unmount = null;
    const ui = await mount(true, false);
    await ui.send("held");
    const held = ui.host.querySelector("[role='log'] [data-orbit-message='user']");
    expect(held?.outerHTML).toBe(oneToOne);
    expect(ui.host.textContent).not.toContain("Sends next: “held”");
    expect(ui.host.querySelector("button[aria-label='Cancel queued message']")).toBeNull();
  });

  it("sends once when the queued line drains while its menu is open", async () => {
    const ui = await mount();
    await ui.send("held");
    await ui.running();
    const sendId = ui.posts[0]!.body.sendId;
    await ui.open("held");
    await act(async () => {
      ui.store().dispatch({ type: "messageAdded", threadId: "thread-helper", message: {
        id: "drained", at: Date.now(), role: "user", kind: "text", text: "held", sendId, queueId: "queue-1",
      } });
      ui.store().dispatch({ type: "consumePendingQueued", threadId: "thread-helper", queueId: "queue-1" });
    });
    await ui.idle();
    await ui.click("[data-menu-send-now]");
    expect(ui.posts).toHaveLength(1);
    expect(ui.host.querySelectorAll("[data-orbit-message='user']")).toHaveLength(1);
  });

  it("sends a room hold into the running turn once", async () => {
    const ui = await mount(true);
    await ui.send("held");
    await ui.open("held");
    await ui.click("[data-menu-send-now]");
    expect(ui.posts.map((post) => post.body.text)).toEqual(["held"]);
    expect(ui.posts[0]!.path).toBe("/api/groups/room/messages");
    expect(ui.host.textContent).not.toContain("Sends next");
  });

  it("sends a room hold once when it flushes while its menu is open", async () => {
    const ui = await mount(true);
    await ui.send("held");
    await ui.open("held");
    await ui.idle();
    expect(ui.posts).toHaveLength(1);
    await ui.click("[data-menu-send-now]");
    expect(ui.posts).toHaveLength(1);
  });

  it("does not cancel the next group hold after the open hold flushes", async () => {
    const ui = await mount(true);
    await ui.send("first");
    await ui.send("second");
    await ui.open("first");
    await ui.idle();
    expect(ui.posts).toHaveLength(1);
    await ui.click("[data-menu-cancel-queued]");
    expect(ui.host.textContent).toContain("second");
    expect(ui.posts).toHaveLength(1);
  });
});

it("names the saved destination when the picker changes before a held message drains", async () => {
  const codex = { instanceId: "codex", model: "gpt-6.3-astra" };
  const claude = { instanceId: "claude", model: "claude-opus-5-5" };
  const store = new Store(() => codex);
  const bot = store.createBot({}, { seedMessages: false });
  const { id, threadId } = bot;
  expect(store.messagesFor(threadId)).toHaveLength(0);
  store.setActivity(id, "working", threadId);
  const noop = () => {};
  // SAFETY: the busy route only uses the in-memory store and queue.
  const route = createBotChatRoutes({
    store, cfg: {}, instanceForBot: () => ({ adapter: { provider: "codex", capabilities: { queueing: true } } }),
    threadSyncGate: { enabled: false }, sendSequencer: new SendSequencer(), noteTalked: noop,
    pullSyncedThread: noop, resolveReplyTarget: noop, markChatLatency: noop, ensureChatLatency: noop,
    busyResumeThreads: new Set(), drainQueuedSends: noop, botHasActiveTurn: () => true, dispatchedAt: () => 1,
  } as never);
  const body = { threadId, sendId: "send-hold-codex-00001", text: "Check the appendix", deliver: "after" };
  const end = vi.fn((_data: string) => {});
  // SAFETY: the route reads a JSON stream and writes the receipt through writeHead and end.
  await route.send(Readable.from([JSON.stringify(body)]) as IncomingMessage, { writeHead: vi.fn(), end } as never, ["", id] as RegExpMatchArray);
  expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({ queued: true, turnModel: codex });
  store.patchBot(id, modelPickPatch(bot, claude));
  const queued = waitingSends();
  const view: Bot = { id, threadId, name: "Helper", title: "", description: "", notifications: false,
    color: "blue", unread: false, busy: true, activity: "working", modelSelection: bot.modelSelection,
    pendingModelSelection: bot.pendingModelSelection, messages: [] };
  const instances: InstanceInfo[] = [
    { ...codex, driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true },
      capabilities: { queueing: true }, models: { default: codex.model, options: [{ id: codex.model, label: "Astra" }] } },
    { ...claude, driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true },
      models: { default: claude.model, options: [{ id: claude.model, label: "Claude Opus" }] } },
  ];
  const { host, store: client } = await mount();
  try {
    await act(async () => {
      client().dispatch({ type: "instances", instances });
      client().dispatch({ type: "hydrate", bots: [view], groups: [], queued, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    });
    const picker = host.querySelector("[data-model-label]")?.textContent;
    const next = host.querySelector("[data-model-next]")?.textContent;
    const row = host.querySelector('[data-mid="' + queued[threadId][0].queueId + '"]');
    expect(row?.textContent, host.textContent ?? "").toContain(body.text);
    store.setActivity(id, "idle");
    const received: unknown[] = [];
    drainSteeredMessages(store, (_bot, _thread, text, message) => { received.push({ text, selection: message?.turnModel }); });
    expect(received).toEqual([{ text: body.text, selection: codex }]);
    const shown = { picker, next, line: row?.textContent, received };
    expect(picker, JSON.stringify(shown)).toMatch(/Claude|Opus/i);
    expect(next, JSON.stringify(shown)).toBe("Next reply");
    expect(row?.textContent, JSON.stringify(shown)).toMatch(/Astra|Codex/i);
    expect(row?.textContent).toContain("Astra · Sends next");
    await act(async () => client().dispatch({ type: "botPatched", bot: { ...view, pendingModelSelection: null } }));
    expect(host.querySelector("[data-model-label]")?.textContent).toBe("Astra");
    expect(row?.textContent).toContain("Sends next");
    expect(row?.textContent).not.toContain("Astra");
  } finally {
    _resetSteerQueue();
  }
});
