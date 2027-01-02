import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ dictation: false, bots: new Array<Bot>(), dispatch: vi.fn<(action: Action) => void>() }));

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: vi.fn(async () => ({})),
  useStoreSelect: (select: (state: unknown) => unknown) => select({ bots: h.bots }),
  useStore: () => ({
    state: { acceptedSends: {}, bots: h.bots, composerFocusBotId: "", instances: [], pendingQueued: {} },
    dispatch: h.dispatch,
  }),
}));
vi.mock("./DesktopCapabilities", async (original) => {
  const actual = await original<typeof import("./DesktopCapabilities")>();
  return { ...actual, useDesktopCapabilities: () => ({ capabilities: { host: { platform: "darwin" }, dictation: { available: h.dictation } }, ready: true }) };
});

import { setDraft, useReplyDraft } from "@/lib/drafts";
import type { Action, Bot, Group, Message } from "@/state/store";
import { groupLineResponders } from "../../shared/room-routing";
import { Composer } from "./Composer";

const bot = (id: string): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [],
  modelSelection: { instanceId: "grok", model: "grok" },
});
const active = bot("Active");
const scout = bot("Scout");
const group: Group = {
  id: "room", threadId: "room-thread", name: "Room", memberIds: [active.id, scout.id], messages: [],
  defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 0,
};
const quoted: Message = { id: "m1", role: "bot", kind: "text", text: "hi", at: 0 };

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;
let replyTo: Message | null = null;
let props: Parameters<typeof Composer>[0] = {};
const cleanups: (() => void)[] = [];

const render = () => act(async () => root!.render(createElement(Composer, { ...props, replyTo, onClearReply: () => { replyTo = null; void render(); } })));

async function mount(where: "1:1" | "group") {
  h.bots = [active, scout, bot("Sage")];
  props = where === "1:1" ? { bot: active } : { group, members: [active, scout] };
  replyTo = quoted;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await render();
  box().focus();
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  h.dictation = false;
  window.localStorage.clear();
  vi.unstubAllGlobals();
  delete (window as { ogb?: unknown }).ogb;
  cleanups.splice(0).forEach((off) => off());
  vi.clearAllMocks();
});

const box = () => host!.querySelector("textarea")!;
const picker = () => host!.querySelector('[role="listbox"]');
const quoteShown = () => replyTo !== null;
const type = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
  box().setSelectionRange(value.length, value.length);
  box().dispatchEvent(new Event("input", { bubbles: true }));
});
const escape = () => act(async () => {
  box().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});
function listen(target: Window | Document, handler: (e: KeyboardEvent) => void, capture = false) {
  target.addEventListener("keydown", handler as EventListener, capture);
  cleanups.push(() => target.removeEventListener("keydown", handler as EventListener, capture));
}

describe.each(["1:1", "group"] as const)("Escape in the %s box with a reply quote", (where) => {
  it("clears only the quote first, then reaches window and document closers", async () => {
    await mount(where);
    await type("half a thought");
    const onWindow = vi.fn();
    const onDocument = vi.fn();
    listen(window, (e) => { if (e.key === "Escape") onWindow(); });
    listen(document, (e) => { if (e.key === "Escape") onDocument(); });

    await escape();
    expect(quoteShown()).toBe(false);
    expect(onWindow).not.toHaveBeenCalled();
    expect(onDocument).not.toHaveBeenCalled();
    expect(box().value).toBe("half a thought");

    await escape();
    expect(onWindow).toHaveBeenCalledTimes(1);
    expect(onDocument).toHaveBeenCalledTimes(1);
  });

  it("keeps the quote when a capture listener takes the key", async () => {
    await mount(where);
    const closer = vi.fn();
    listen(window, (e) => { if (e.key === "Escape") { e.preventDefault(); closer(); } }, true);

    await escape();
    expect(closer).toHaveBeenCalledTimes(1);
    expect(quoteShown()).toBe(true);
  });

  it("closes the @ list before the quote", async () => {
    await mount(where);
    await type("hi @S");
    expect(picker()).not.toBeNull();

    await escape();
    expect(picker()).toBeNull();
    expect(quoteShown()).toBe(true);

    await escape();
    expect(quoteShown()).toBe(false);
  });

  it("keeps the quote while an IME composition runs", async () => {
    await mount(where);
    await act(async () => box().dispatchEvent(new Event("compositionstart", { bubbles: true })));

    await escape();
    expect(quoteShown()).toBe(true);

    await act(async () => box().dispatchEvent(new Event("compositionend", { bubbles: true })));
    await escape();
    expect(quoteShown()).toBe(false);
  });

  it("stops dictation before the quote and the side pane", async () => {
    h.dictation = true;
    const speechStop = vi.fn(async () => {});
    (window as { ogb?: unknown }).ogb = {
      onSpeechTranscript: () => () => {},
      onSpeechEnd: () => () => {},
      speechStart: vi.fn(async () => {}),
      speechStop,
    };
    await mount(where);
    const mic = host!.querySelector<HTMLButtonElement>('button[aria-label="Start dictation"]')!;
    await act(async () => mic.click());
    expect(host!.querySelector('button[aria-label="Stop dictation"]')).not.toBeNull();
    box().focus();
    const closePane = vi.fn();
    listen(window, (e) => { if (e.key === "Escape" && !e.defaultPrevented) closePane(); });

    await escape();
    expect(speechStop).toHaveBeenCalled();
    expect(closePane).not.toHaveBeenCalled();
    expect(host!.querySelector('button[aria-label="Stop dictation"]')).toBeNull();
    expect(quoteShown()).toBe(true);

    await escape();
    expect(quoteShown()).toBe(false);
  });
});

it.each([
  ["Escape sends the next line to the usual bot", false, active.id],
  ["a restored answer goes to the quoted bot", true, scout.id],
] as const)("saved reply outside the loaded page: %s", async (_name, typed, expected) => {
  vi.stubGlobal("localStorage", window.localStorage);
  h.bots = [active, scout];
  const room: Group = { ...group, threadId: `saved-${expected}`, hasMore: true, defaultResponder: { kind: "member", botId: active.id } };
  const id = `group:${room.id}:${room.threadId}`;
  const older = { ...quoted, from: { botId: scout.id, name: scout.name } };
  const text = "Check the budget";
  localStorage.setItem("omb-reply-drafts", JSON.stringify({ [room.threadId]: older.id }));
  if (typed) setDraft(localStorage, id, text);
  function Box() {
    const draft = useReplyDraft(room.threadId, id, room.messages);
    return createElement(Composer, { group: room, members: h.bots, replyTo: draft.replyTo, onClearReply: draft.clearReply, onConsumeReply: draft.consumeReply });
  }
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(Box)));
  if (typed) expect(box().value).toBe(text);
  else {
    expect.soft(host.querySelector("[data-reply-quote]")).not.toBeNull();
    await escape();
    expect(host.querySelector("[data-reply-quote]")).toBeNull();
    await type(text);
  }
  await act(async () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })));
  const sent = h.dispatch.mock.calls.map(([action]) => action).find(action => action.type === "sendGroup")!;
  const reply = sent.replyToId === older.id ? older : undefined;
  expect(groupLineResponders(sent.text, h.bots, [], [], room.defaultResponder, reply, sent.mentionIds, sent.mentionAt).map(bot => bot.id)).toEqual([expected]);
  expect(sent.replyToId).toBe(typed ? older.id : undefined);
});

describe("Escape in the box without a quote", () => {
  it("leaves the key to every other listener, as before", async () => {
    await mount("1:1");
    replyTo = null;
    await render();
    const onWindow = vi.fn();
    listen(window, (e) => { if (e.key === "Escape" && !e.defaultPrevented) onWindow(); });

    await escape();
    expect(onWindow).toHaveBeenCalledTimes(1);
  });
});

it("a click on the reply quote leaves the caret and the selection where they were", async () => {
  await mount("1:1");
  await type("draft");
  box().setSelectionRange(1, 3);
  const words = [...host!.querySelectorAll("[data-orbit-composer-frame] span")].find((el) => el.textContent === "hi")!;
  await act(async () => {
    words.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    words.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  expect([box().selectionStart, box().selectionEnd]).toEqual([1, 3]);
});
