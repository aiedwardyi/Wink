// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bubble only needs a dispatch to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStoreDispatch: () => () => {} }));

import type { Message } from "@/state/store";
import { Bubble, ChatBusyContext, versionProps } from "./ChatBubble";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => { document.body.innerHTML = ""; });

const sent: Message = { id: "u1", at: 1, role: "user", kind: "text", text: "two words" };

async function pencil(busy: boolean | "elsewhere", message = sent, editable?: boolean) {
  const onStartEdit = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const bubble = createElement(Bubble, {
    botId: "b1", threadId: "t1", botName: "Bot", botFolder: undefined, hasMore: false, pinned: false, message,
    ...versionProps([message], message), editing: false, isLastBotText: false,
    queuedActions: message.placeholder ? { cancel: () => {}, editable } : undefined,
    onStartEdit, onCancelEdit: () => {}, onSubmitEdit: () => {}, onReply: () => {}, onMessageMenu: () => {},
  });
  await act(async () => root.render(createElement(ChatBusyContext.Provider, { value: busy }, bubble)));
  const button = host.querySelector<HTMLButtonElement>("button[aria-label='Edit message']");
  await act(async () => button?.click());
  await act(async () => root.unmount());
  return onStartEdit.mock.calls.flat()[0]?.id;
}

describe("the pencil on a sent message", () => {
  it("stays while the bot works in this chat", async () => {
    expect(await pencil(false)).toBe("u1");
    expect(await pencil(true)).toBe("u1");
  });

  it("steps aside while the bot works in another chat", async () => {
    expect(await pencil("elsewhere")).toBeUndefined();
  });

  it("is on a line that waits in the queue, not on one still on its way there", async () => {
    const waiting: Message = { ...sent, id: "queue-1", placeholder: true };
    expect(await pencil(true, waiting, true)).toBe("queue-1");
    expect(await pencil(true, waiting, false)).toBeUndefined();
  });
});
