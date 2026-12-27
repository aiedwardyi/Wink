// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { activeLocale, applyLocale } from "./i18n";
import { splitAttachedImages } from "./composer-attachments";
import { PointAsk } from "./point-ask";
import { needsPointFlush } from "./point-stream";
import type { Action, Bot } from "@/state/store-types";

const bot: Bot = {
  id: "one", name: "봇", threadId: "chat", color: "blue", messages: [],
  title: "", description: "", notifications: false, unread: false, modelSelection: { instanceId: "test", model: "test" },
};
const state = { bots: [bot], selectedId: "one", connected: true, appSettingsOpen: false, acceptedSends: {}, config: null };
const dispatch = vi.fn<(action: Action) => void>();

const locale = activeLocale();
const root = () => createRoot(document.createElement("div"));
let mounted: ReturnType<typeof root> | undefined;
const target = vi.fn();
const reply = vi.fn();
let ask: (event: PointRequest) => void;

function render(selected?: Bot, platform = "win32") {
  const app = mounted ??= root();
  vi.stubGlobal("ogb", { platform, pointTarget: target, pointReply: reply, onPointAsk: (receive: typeof ask) => { ask = receive; return () => {}; } });
  flushSync(() => app.render(createElement(PointAsk, { bot: selected, state, dispatch })));
}

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  localStorage.removeItem("omb-point-last-bot");
  applyLocale(locale);
  state.appSettingsOpen = false;
  state.selectedId = "one";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps the last chat through settings and a room, including a language switch", () => {
  applyLocale("en");
  render(bot);
  expect(target).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "one", placeholder: "Message 봇" }));
  mounted?.unmount();
  mounted = root();
  state.appSettingsOpen = true;
  state.selectedId = "room";
  applyLocale("ko");
  render();
  expect(target).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "one", title: "봇에게 질문하기", placeholder: "봇에게 메시지 보내기" }));
  ask({ type: "open", botId: "one", threadId: "chat", session: "s" });
  expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "one", reveal: true });
});

it("does not arm the shortcut on other platforms", () => {
  render(bot, "darwin");
  expect(target).not.toHaveBeenCalled();
});

const request = { type: "send", botId: "one", threadId: "chat", session: "s", sendId: "q", question: "Why?", images: [new Uint8Array([1, 2])] } as const;
const area = [new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5, 6])];

it("sends the original area parts in order then the window in one message", async () => {
  const names = ["left.png", "right.png", "window.png"];
  const upload = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ path: names.shift(), mime: "image/png", bytes: 2 }));
  vi.stubGlobal("fetch", upload);
  render(bot);
  await ask({ ...request, images: area });
  expect(upload.mock.calls.map(([, options]) => options.body)).toEqual(area);
  expect(dispatch).toHaveBeenCalledOnce();
  const [message] = dispatch.mock.calls[0];
  if (message.type !== "send") throw new Error();
  expect(splitAttachedImages(message.text).images).toEqual(["left.png", "right.png", "window.png"]);
});

it("sends nothing when the second part fails", async () => {
  const upload = vi.fn().mockResolvedValueOnce(Response.json({ path: "left.png", mime: "image/png", bytes: 2 })).mockRejectedValueOnce(new Error());
  vi.stubGlobal("fetch", upload);
  render(bot);
  await ask({ ...request, images: area });
  expect(upload).toHaveBeenCalledTimes(2);
  expect(dispatch).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledWith("s", { type: "sendError", sendId: "q" });
});

it("never sends the window description without its pictures", async () => {
  render(bot);
  await ask({ ...request, images: [], spot: { title: "Report", text: "" } });
  expect(dispatch).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledWith("s", { type: "sendError", sendId: "q" });
});

it.each(["en", "ko"] as const)("sends only what was typed and the picture, never the window's name or words, in %s", async language => {
  applyLocale(language);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "window.png", mime: "image/png", bytes: 2 })));
  render(bot);
  await ask({ ...request, spot: { title: "Program Manager", text: "Desktop" } });
  await ask({ ...request, spot: { title: "Report", text: "" } });
  for (const [action] of dispatch.mock.calls) {
    const text = action.type === "send" ? action.text : "";
    expect(splitAttachedImages(text)).toMatchObject({ display: "Why?", images: ["window.png"] });
    expect(text).not.toMatch(/Program Manager|Report|pasted-text/);
  }
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("sends a screenshot without words as the picture alone", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "window.png", mime: "image/png", bytes: 2 })));
  render(bot);
  await ask({ ...request, question: "", spot: { title: "Report", text: "Total" } });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "send", text: '<attached-image path="window.png" />' }));
});

it("sends through the chat with one upload, confirms receipt and keeps a follow-up text-only", async () => {
  const upload = vi.fn(async () => Response.json({ path: "window.png", mime: "image/png", bytes: 2 }));
  vi.stubGlobal("fetch", upload);
  render(bot);
  await ask(request);
  const first = dispatch.mock.calls[0][0];
  expect(first).toMatchObject({ type: "send", threadId: "chat", text: 'Why?\n\n<attached-image path="window.png" />' });
  if (first.type !== "send") throw new Error();
  expect(first.keep).toBeUndefined();
  flushSync(() => first.onAccepted?.());
  expect(reply).toHaveBeenCalledWith("s", { type: "accepted", sendId: "q" });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  expect(needsPointFlush("chat")).toBe(true);
  expect(needsPointFlush("another")).toBe(false);
  await ask({ ...request, images: undefined, question: "Next?", sendId: "next" });
  expect(upload).toHaveBeenCalledOnce();
  const next = dispatch.mock.calls[1][0];
  expect(next).toMatchObject({ type: "send", botId: "one", threadId: "chat", text: "Next?" });
  if (next.type !== "send") throw new Error();
  next.onRejected?.(false);
  expect(reply).toHaveBeenCalledWith("s", { type: "sendError", sendId: "next" });
  flushSync(() => ask({ type: "close", session: "s" }));
  expect(needsPointFlush("chat")).toBe(false);
  hidden.mockRestore();
});

it("shows what is typed in the app in the open window too, and only lines the app shows", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "window.png", mime: "image/png", bytes: 2 })));
  render(bot);
  await ask(request);
  const sent = dispatch.mock.calls[0][0];
  if (sent.type !== "send") throw new Error();
  flushSync(() => sent.onAccepted?.());
  type Line = Bot["messages"][number];
  const lines: Omit<Line, "id" | "at" | "kind">[] = [
    { role: "user", text: "Before the window opened" },
    { role: "user", text: sent.text, sendId: "q" },
    { role: "bot", text: "Because." },
    { role: "user", text: 'And here?\n\n<attached-image path="a.png" />', sendId: "typed in the app" },
    { role: "user", text: '<attached-image path="b.png" />' },
    { role: "user", text: "From a teammate", from: { botId: "two", name: "Two", color: "red" } },
    { role: "bot", text: "Read two files", summarized: true },
    { role: "bot", text: "Here too." },
  ];
  const talking = { ...bot, messages: lines.map((line, at): Line => ({ ...line, id: String(at), at, kind: "text" })) };
  flushSync(() => mounted!.render(createElement(PointAsk, { bot: talking, state: { ...state, bots: [talking] }, dispatch })));
  expect(reply.mock.lastCall?.[1].rows).toEqual([
    { id: "q", question: true, text: "Why?" },
    { id: "2", text: "Because." },
    { id: "3", question: true, text: "And here?" },
    { id: "7", text: "Here too." },
  ]);
});

it("finishes saving the pictures after closing and reports failure in the chat", async () => {
  const upload = vi.fn(async () => Response.json({ path: "p", mime: "image/png", bytes: 1 }));
  vi.stubGlobal("fetch", upload);
  render(bot);
  const uploading = ask({ ...request, images: area });
  ask({ type: "close", session: "s" });
  await uploading;
  expect(upload).toHaveBeenCalledTimes(3);
  expect(dispatch).toHaveBeenCalledOnce();
  const [send] = dispatch.mock.calls[0];
  if (send.type !== "send") throw new Error();
  expect(send.botId).toBe("one");
  send.onRejected?.(false);
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "error" }));
});

it("publishes only a connected device bot and sends through that page", async () => {
  vi.stubGlobal("pointDevice", { pointTarget: target, pointReply: reply, onPointAsk: (receive: typeof ask) => { ask = receive; return () => {}; } });
  const app = mounted = root();
  const show = (connected: boolean) => flushSync(() => app.render(createElement(PointAsk, { bot, state: { ...state, connected }, dispatch })));
  show(true);
  expect(target).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "one" }));
  expect(target.mock.lastCall?.[0]).not.toHaveProperty("face");
  await ask({ ...request, images: undefined });
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: "one" }));
  show(false);
  expect(target).toHaveBeenLastCalledWith(null);
});
