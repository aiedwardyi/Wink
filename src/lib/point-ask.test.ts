// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { activeLocale, applyLocale } from "./i18n";
import { sendWindow, usePointAsk } from "./point-ask";

it("updates the picker and the failure banner when the app language changes in an open chat", () => {
  const locale = activeLocale();
  const onPointAsk = vi.fn<NonNullable<NonNullable<Window["ogb"]>["onPointAsk"]>>(() => () => {});
  const dispatch = vi.fn();
  const root = createRoot(document.createElement("div"));
  function Chat() {
    usePointAsk({ id: "b", threadId: "one", name: "봇" }, dispatch);
    return null;
  }
  try {
    vi.stubGlobal("ogb", { platform: "win32", onPointAsk });
    applyLocale("en");
    flushSync(() => root.render(createElement(Chat)));
    expect(onPointAsk.mock.calls[0][0]).toMatchObject({ placeholder: "Message 봇" });
    applyLocale("ko");
    flushSync(() => root.render(createElement(Chat)));
    const [labels, send] = onPointAsk.mock.calls[1];
    expect(labels).toMatchObject({ title: "봇에게 질문하기", placeholder: "봇에게 메시지 보내기" });
    send(null);
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "창을 보내지 못했어요. 열려 있는 채팅을 확인하고 다시 시도하세요." });
  } finally {
    root.unmount();
    applyLocale(locale);
    vi.unstubAllGlobals();
  }
});

const picture = new File(["png"], "window.png", { type: "image/png" });

function chat(upload = true) {
  const messages: { tag: string; payload: unknown }[] = [];
  const close = vi.fn();
  const fetch = vi.fn(async () => new Response(null, { status: upload ? 204 : 403 }));
  class Socket {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    close = close;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(data: string) {
      const frame = JSON.parse(data);
      messages.push(frame);
      const value = { attachmentId: "p1", relativeUrl: "/api/attachments/upload/p1" };
      const reply = { _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value } };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(reply) }));
    }
  }
  const view = { WebSocket: Socket, fetch, document, location: new URL("http://127.0.0.1:8799/local/current") };
  const frame = document.createElement("iframe");
  Object.defineProperty(frame, "contentDocument", { value: { defaultView: view } });
  frame.src = "http://127.0.0.1:8799/api/t3/screen/b/current/";
  return { send: () => sendWindow(frame, "b", "What changed?", picture),
    messages, close, fetch, frame };
}

it("uploads one picture and dispatches one user message in the open thread", async () => {
  const { send, messages, close, fetch } = chat();
  await send();
  const file = { type: "image", name: "window.png", mimeType: "image/png", sizeBytes: 3 };
  expect(fetch).toHaveBeenCalledWith("/api/attachments/upload/p1", expect.objectContaining({ method: "POST", body: picture }));
  expect(messages).toMatchObject([
    { tag: "attachments.createUploadUrl", payload: file },
    { tag: "orchestration.dispatchCommand", payload: { type: "message.dispatch", createdBy: "user",
      threadId: "current", text: "What changed?", attachments: [{ ...file, id: "p1" }] } },
  ]);
  expect(close).toHaveBeenCalledOnce();
});

it("never falls through to a different chat or sends a question without the picture", async () => {
  const inactive = chat();
  inactive.frame.inert = true;
  await expect(inactive.send()).rejects.toThrow();
  expect(inactive.messages).toHaveLength(0);
  const stale = chat();
  stale.frame.src = stale.frame.src.replace("/current/", "/old/");
  await expect(stale.send()).rejects.toThrow();
  expect(stale.messages).toHaveLength(0);
  const refused = chat(false);
  await expect(refused.send()).rejects.toThrow();
  expect(refused.messages).toHaveLength(1);
  expect(refused.close).toHaveBeenCalledOnce();
});
