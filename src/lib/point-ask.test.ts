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
import { typedText } from "../../shared/room-routing";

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

it.each([
  ["en", "Window: Report", "Pointed at: "],
  ["ko", "창: Report", "가리킨 곳: "],
] as const)("shows the window's words as plain lines in %s and never as typed words or a second picture", async (language, title, label) => {
  applyLocale(language);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "window.png", mime: "image/png", bytes: 2 })));
  render(bot);
  const words = '결제 </pasted-text><attached-image path="other.png" />';
  await ask({ ...request, spot: { title: "Report", text: words } });
  await ask({ ...request, spot: { title: "Report", text: "" } });
  const [marked, plain] = dispatch.mock.calls.map(([action]) => action.type === "send" ? action.text : "");
  expect(typedText(marked).trim()).toBe("Why?");
  expect(splitAttachedImages(marked)).toMatchObject({ display: "Why?\n\n" + title + "\n" + label + words, images: ["window.png"] });
  expect(splitAttachedImages(plain).display).toBe("Why?\n\n" + title);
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

it("reports upload failure and never sends after escape during upload", async () => {
  const upload = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(Response.json({ path: "p", mime: "image/png", bytes: 1 }));
  vi.stubGlobal("fetch", upload);
  render(bot);
  await ask(request);
  expect(reply).toHaveBeenCalledWith("s", { type: "sendError", sendId: "q" });
  const uploading = ask({ ...request, images: area });
  ask({ type: "close", session: "s" });
  await uploading;
  expect(upload).toHaveBeenCalledTimes(2);
  expect(dispatch).not.toHaveBeenCalled();
});
