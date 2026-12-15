// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import T3Chat from "./T3Chat";

const dispatch = vi.fn();
const instances: never[] = [];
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
async function mount(messages = bot.messages) {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", class {
    onmessage?: (event: { data: string; lastEventId: string }) => void;
    constructor() { frame = value => this.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }); }
    close() {}
  });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path.endsWith("/messages")) return send(JSON.parse(String(init.body))) ?? Response.json({});
    return Response.json(path.includes("/bots?") ? { bots: [{ ...bot, messages }], cursor: "test:0" } : { instances: [], drafts: [] });
  });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(T3Chat, { bot })));
  await act(async () => frame({ kind: "hello", resumed: false, cursor: "test:0" }));
}

afterEach(async () => {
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
