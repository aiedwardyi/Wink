// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { activeLocale, applyLocale } from "./i18n";
import { splitAttachedImages } from "./composer-attachments";
import { PointAsk } from "./point-ask";
import type { Action, Bot, Group } from "@/state/store-types";

const bot: Bot = {
  id: "one", name: "봇", threadId: "chat", color: "blue", messages: [],
  title: "", description: "", notifications: false, unread: false, modelSelection: { instanceId: "test", model: "test" },
};
const groups: Group[] = [];
const state = { bots: [bot], groups, selectedId: "one", connected: true, appSettingsOpen: false, acceptedSends: {}, config: null };
const dispatch = vi.fn<(action: Action) => void>();

const locale = activeLocale();
const root = () => createRoot(document.createElement("div"));
let mounted: ReturnType<typeof root> | undefined;
const target = vi.fn();
const reply = vi.fn();
let ask: (event: PointRequest) => void;

function render(selected?: Bot, platform = "win32", group?: Group) {
  const app = mounted ??= root();
  vi.stubGlobal("ogb", { platform, pointTarget: target, pointReply: reply, onPointAsk: (receive: typeof ask) => { ask = receive; return () => {}; } });
  flushSync(() => app.render(createElement(PointAsk, { bot: selected, group, state, dispatch })));
}

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  localStorage.removeItem("omb-point-last-bot");
  applyLocale(locale);
  groups.length = 0;
  state.appSettingsOpen = false;
  state.selectedId = "one";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps the last chat through settings, including a language switch", () => {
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

it("hands the next question its turn once this one has reached the chat", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "one.png", mime: "image/png", bytes: 2 })));
  render(bot);
  await ask(request);
  const [send] = dispatch.mock.calls[0];
  if (send.type !== "send") throw new Error();
  expect(reply).toHaveBeenCalledWith("s", { type: "posting", sendId: "q", text: send.text });
  send.onRejected?.(true);
  expect(reply).toHaveBeenLastCalledWith("s", { type: "stopped", sendId: "q" });
});

it.each([true, false])("uses the original send and picture after a lost receipt, already visible: %s", async arrived => {
  const posted = { sendId: "first", text: 'Why?\n\n<attached-image path="original.png" />' };
  const upload = vi.fn(async () => Response.json({ path: "new.png", mime: "image/png", bytes: 2 }));
  vi.stubGlobal("fetch", upload);
  render(bot);
  const messages: Bot["messages"] = arrived ? [{ ...posted, id: "line", role: "user", kind: "text", at: 1 }] : [];
  flushSync(() => mounted!.render(createElement(PointAsk, { bot, state: { ...state, bots: [{ ...bot, messages }] }, dispatch })));
  await ask({ ...request, posted });
  expect(upload).not.toHaveBeenCalled();
  if (arrived) {
    expect(dispatch).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledExactlyOnceWith("s", { type: "accepted", sendId: "q" });
  } else expect(dispatch).toHaveBeenCalledWith(expect.objectContaining(posted));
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

it.each(["refused", "error"])("returns a %s to the original box after switching chat", async why => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "p", mime: "image/png", bytes: 1 })));
  render(bot);
  await ask(request);
  render({ ...bot, id: "two" });
  const [send] = dispatch.mock.calls[0];
  if (send.type !== "send") throw new Error();
  expect(send.botId).toBe("one");
  expect(send.keep).toBeUndefined();
  if (why === "refused") send.onRejected?.(false);
  else send.onError?.();
  expect(reply.mock.calls).toEqual([["s", { type: "posting", sendId: "q", text: send.text }], ["s", { type: "sendError", sendId: "q" }]]);
});

it("never redirects a picture when the topic changes during upload", async () => {
  let finish!: (response: Response) => void;
  const upload = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal("fetch", () => upload);
  render(bot);
  const uploading = ask(request);
  const other = { ...bot, threadId: "other" };
  flushSync(() => mounted!.render(createElement(PointAsk, { bot: other, state: { ...state, bots: [other] }, dispatch })));
  finish(Response.json({ path: "p", mime: "image/png", bytes: 1 }));
  await uploading;
  expect(dispatch).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledExactlyOnceWith("s", { type: "sendError", sendId: "q" });
});

it.each(["win32", "darwin"])("a connected %s chat receives the picture through its own page", async platform => {
  vi.stubGlobal("ogb", { platform, pointTarget: vi.fn(), pointReply: vi.fn() });
  vi.stubGlobal("pointDevice", { pointTarget: target, pointReply: reply, onPointAsk: (receive: typeof ask) => { ask = receive; return () => {}; } });
  const app = mounted = root();
  const show = (connected: boolean) => flushSync(() => app.render(createElement(PointAsk, { bot, state: { ...state, connected }, dispatch })));
  show(true);
  expect(target).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "one" }));
  expect(target.mock.lastCall?.[0]).not.toHaveProperty("face");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "pc.png", mime: "image/png", bytes: 2 })));
  await ask(request);
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: "one" }));
  const [send] = dispatch.mock.calls[0];
  if (send.type !== "send") throw new Error();
  send.onAccepted?.();
  expect(reply.mock.calls).toEqual([["s", { type: "posting", sendId: "q", text: send.text }], ["s", { type: "accepted", sendId: "q" }]]);
  expect(window.ogb?.pointReply).not.toHaveBeenCalled();
  show(false);
  expect(target).toHaveBeenLastCalledWith(null);
});

it("sends to the group and topic shown when the box opened even after switching back to a bot", async () => {
  const group: Group = {
    id: "design", name: "Design", threadId: "review", memberIds: ["one"], defaultResponder: { kind: "everyone" },
    bulletin: "", unread: false, createdAt: 1, messages: [],
  };
  groups.push(group);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "review.png", mime: "image/png", bytes: 2 })));
  render(bot);
  render(undefined, "win32", group);
  expect(target.mock.lastCall?.[0]).toMatchObject({ groupId: group.id, threadId: group.threadId, name: group.name });
  render(bot);
  await ask({ type: "send", groupId: group.id, threadId: group.threadId, question: "Look", images: area.slice(0, 1), session: "group", sendId: "q" });
  const send = dispatch.mock.calls[0][0];
  expect(send).toMatchObject({ type: "sendGroup", groupId: "design", threadId: "review", text: 'Look\n\n<attached-image path="review.png" />' });
  if (send.type !== "sendGroup") throw new Error();
  send.onAccepted?.();
  expect(reply.mock.calls).toEqual([["group", { type: "posting", sendId: "q", text: send.text }], ["group", { type: "accepted", sendId: "q" }]]);
});

it("a receipt only confirms delivery and never opens an answer stream", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ path: "report.png", mime: "image/png", bytes: 2 })));
  render(bot);
  await ask(request);
  const send = dispatch.mock.calls[0][0];
  if (send.type !== "send") throw new Error();
  flushSync(() => send.onAccepted?.());
  expect(reply.mock.calls).toEqual([["s", { type: "posting", sendId: "q", text: send.text }], ["s", { type: "accepted", sendId: "q" }]]);
});
