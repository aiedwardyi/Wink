// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import T3Chat from "./T3Chat";

const dispatch = vi.fn();
let instances: InstanceInfo[] = [];
// oxlint-disable-next-line anti-slop/no-module-mocking -- exercise the real Preview session with an isolated outer store.
vi.mock("@/state/store", async original => ({
  ...await original<object>(), useStore: () => ({ state: { terminalPanes: {}, instances }, dispatch }), useStoreDispatch: () => dispatch,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const question: Message = { id: "q", at: 1, role: "user", kind: "text", text: "Any news?" };
const answer: Message = { id: "a", parentId: "q", at: 2, role: "bot", kind: "text", text: "The report is ready." };
const bot: Bot = { id: "test", threadId: "thread", name: "Atlas", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "sample" }, messages: [question, answer], activeLeafId: "a" };

let root: ReturnType<typeof createRoot>;
let frame: (value: object) => void;
const send = vi.fn();
async function mount(messages = bot.messages, status = {}, queue: { queueId: string; text: string }[] = []) {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", class {
    onmessage?: (event: { data: string; lastEventId: string }) => void;
    constructor() { frame = value => this.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }); }
    close() {}
  });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path.endsWith("/messages")) return send(JSON.parse(String(init.body))) ?? Response.json({});
    return Response.json(path.includes("/bots?") ? { bots: [{ ...bot, messages, ...status }], queued: { thread: queue }, cursor: "test:0" } : { instances, drafts: [] });
  });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(T3Chat, { bot })));
  await act(async () => frame({ kind: "hello", resumed: false, cursor: "test:0" }));
}

afterEach(async () => {
  instances = [];
  await act(async () => root.unmount());
  document.body.replaceChildren();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function open(selector: string) {
  const target = document.querySelector(selector)!;
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
  return document.querySelector("[data-message-menu]");
}

const presence = () => document.querySelector("[data-turn-mascot].turn-mascot-in");

it("keeps the transcript open while sign-in refreshes the picker and a removed pin asks for a choice", async () => {
  const codex: InstanceInfo = { instanceId: "codex", driverKind: "codex", displayName: "Codex",
    models: { default: "", options: [] }, snapshot: { state: "unavailable", authenticated: false } };
  instances = [codex];
  await mount();
  expect(document.body.textContent).toContain("The report is ready.");
  expect(document.body.textContent).toContain("Sign in to Codex");
  const transcript = document.querySelector("[data-orbit-transcript]");
  instances = [{ ...codex, snapshot: { state: "available", authenticated: true },
    models: { default: "sample", options: [{ id: "sample", label: "Sample" }] } }];
  await act(async () => root.render(createElement(T3Chat, { bot })));
  expect(document.body.textContent).not.toContain("Sign in to Codex");
  expect(document.querySelector("[data-orbit-transcript]")).toBe(transcript);
  await act(async () => frame({ kind: "bot", bot: { ...bot, modelSelection: { instanceId: "codex", model: "gone" } } }));
  expect(document.body.textContent).toContain("This model isn't available");
});

it("keeps a single model picker in the header before the pane button and out of the composer", async () => {
  await mount();
  const label = document.querySelector("header [data-model-label]");
  expect(label?.textContent).toContain("sample");
  expect(document.querySelectorAll("[data-model-label]")).toHaveLength(1);
  expect(document.querySelector("[data-orbit-composer-frame] [data-model-label]")).toBeNull();
  const pane = document.querySelector("header [data-show-pane-button]")!;
  expect(label!.compareDocumentPosition(pane) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps the draft and queue when a pending model arrives in the header", async () => {
  await mount(bot.messages, { busy: true }, [{ queueId: "queued", text: "Later" }]);
  const editor = document.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "Draft");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => frame({ kind: "bot", bot: { ...bot, busy: true,
    pendingModelSelection: { instanceId: "codex", model: "next-model" } } }));
  expect(document.querySelector("header [data-model-label]")?.textContent).toContain("next-model");
  expect(document.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")?.value).toBe("Draft");
  expect(document.querySelector('[aria-label="Queued message 1 of 1"]')?.textContent).toContain("Later");
});

const runtime = (type: string, extra = {}) => frame({ kind: "runtime", event: {
  type, provider: "codex", providerInstanceId: "codex", turnId: "q", threadId: "thread", createdAt: new Date().toISOString(), ...extra,
} });

it("restores the original start time, shows activity before text and docks while streaming", async () => {
  await mount([question], { activeLeafId: "q", busy: true, activity: "working", turnStartedAt: Date.now() - 64000 });
  expect(presence()?.textContent).toContain("1m ");
  await act(async () => {
    runtime("turn.started");
    runtime("item.started", { itemId: "tool", itemType: "tool", title: "Read" });
  });
  expect(document.body.textContent).toContain("Read");
  expect(presence()).toBeTruthy();
  await act(async () => runtime("content.delta", { streamKind: "assistant_text", delta: "First words" }));
  expect(presence()?.classList.contains("turn-mascot-docked")).toBe(true);
  await act(async () => runtime("turn.completed", { ok: true }));
  expect(presence()).toBeNull();
});

it("uses the thinking label when the model emits reasoning before text", async () => {
  await mount();
  await act(async () => {
    runtime("turn.started");
    runtime("content.delta", { streamKind: "reasoning_text", delta: "private" });
  });
  expect(presence()?.textContent).toContain("Thinking");
  expect(document.body.textContent).not.toContain("private");
});

it.each(["stopped", "failed"])("clears working status after a %s turn", async reason => {
  await mount();
  await act(async () => runtime("turn.started"));
  expect(presence()).toBeTruthy();
  await act(async () => runtime("turn.completed", { ok: false, reason }));
  expect(presence()).toBeNull();
});

it("hides the working line while waiting for a user decision", async () => {
  await mount();
  await act(async () => runtime("turn.started"));
  expect(presence()).toBeTruthy();
  await act(async () => frame({ kind: "bot", bot: { ...bot, busy: true, activity: "waiting-on-you" } }));
  expect(presence()).toBeNull();
});

it("opens the bot menu, dispatches a reaction and renders its live patch", async () => {
  await mount();
  const menu = await open('[data-mid="a"] p');
  expect(menu?.querySelector("[data-menu-copy]")).toBeTruthy();
  expect(menu?.querySelector("[data-menu-pin]")).toBeTruthy();
  await act(async () => menu!.querySelector<HTMLButtonElement>('[data-menu-reaction="👍"]')!.click());
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleReaction", threadId: "thread", messageId: "a", emoji: "👍" }));
  await act(async () => frame({ kind: "message.patch", threadId: "thread", message: { ...answer, reactions: [{ emoji: "👍", by: "user" }] } }));
  expect(document.querySelector('[data-mid="a"] [data-message-reactions]')).toBeTruthy();
});

it("pins the original Preview id through the existing bot action", async () => {
  await mount();
  const menu = await open('[data-mid="a"] p');
  await act(async () => menu!.querySelector<HTMLButtonElement>("[data-menu-pin]")!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: bot.id, patch: { pinnedMessageId: answer.id } });
});

it("keeps a quote after a failed send and renders it with the accepted reply", async () => {
  await mount();
  const menu = await open("[data-user-message-bubble]");
  expect(menu?.querySelector("[data-menu-reaction]")).toBeNull();
  await act(async () => menu!.querySelector<HTMLButtonElement>("[data-menu-reply]")!.click());
  const box = document.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
  expect(box.parentElement?.textContent).toContain(question.text);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "More");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = () => act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Submit message"]')!.click());
  send.mockReturnValueOnce(Response.json({ error: "Chat changed" }, { status: 409 }));
  await submit();
  expect(box.value).toBe("More");
  expect(box.parentElement?.textContent).toContain(question.text);
  await submit();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: "More", replyToId: "q" }));
  expect(send).toHaveBeenCalledTimes(2);
  expect(box.parentElement?.textContent).not.toContain(question.text);
  await act(async () => frame({ kind: "message", threadId: "thread", message: { ...question, id: "next", text: "More", parentId: "a", replyToId: "q" } }));
  expect(document.querySelector('[data-mid="next"]')?.textContent).toContain(question.text);
});

it.each(["[data-file-link]", "[data-linked-picture] img"])("leaves %s to the file menu", async selector => {
  vi.stubGlobal("ogb", { openFile: vi.fn() });
  await mount([question, { ...answer, text: "See [the picture](C:/work/result.png) here." }]);
  expect(await open(selector)).toBeNull();
  expect(document.querySelector("[data-file-menu]")).toBeTruthy();
});
