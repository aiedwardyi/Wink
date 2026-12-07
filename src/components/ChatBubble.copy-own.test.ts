// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bubble only needs a dispatch to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStoreDispatch: () => () => {} }));

import type { Message } from "@/state/store";
import { Bubble, versionProps } from "./ChatBubble";
import { MessageMenu, type MessageMenuRequest } from "./MessageMenu";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

// his line sent while the bot was Thinking: on screen, not yet stored
const sent: Message = { id: "send-1", sendId: "send-1", at: 1, role: "user", kind: "text", text: "Lets burn up rocknbllock", placeholder: true };

async function bubble(queued: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)", addEventListener: () => {}, removeEventListener: () => {} }));
  const asked: MessageMenuRequest[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(Bubble, {
    botId: "b1", threadId: "t1", botName: "Bot", botFolder: undefined, busy: true, hasMore: false, pinned: false, message: sent,
    ...versionProps([sent], sent), editing: false, isLastBotText: false,
    queuedActions: queued ? { cancel: () => {} } : undefined,
    onStartEdit: () => {}, onCancelEdit: () => {}, onSubmitEdit: () => {}, onReply: () => {},
    onMessageMenu: (request) => { asked.push(request); },
  })));
  const row = host.querySelector<HTMLElement>("[data-orbit-message=user]")!;
  // the ContextMenu key asks for the same menu a phone hold opens
  await act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true, cancelable: true })); });
  const hoverCopy = Boolean(host.querySelector("[data-message-hover-actions] button[aria-label='Copy message']"));
  const hoverReply = Boolean(host.querySelector("[data-message-hover-actions] button[aria-label='Reply to message']"));
  const opened = asked[0];
  const menuRoot = createRoot(document.body.appendChild(document.createElement("div")));
  if (opened?.kind === "message") {
    await act(async () => menuRoot.render(createElement(MessageMenu, { x: 10, y: 10, opener: row, target: opened.target, onReply: () => {}, onPin: () => {}, onClose: () => {} })));
  }
  return {
    hoverCopy,
    hoverReply,
    menuCopy: Boolean(document.querySelector("[data-message-menu] [data-menu-copy]")),
    menuReply: Boolean(document.querySelector("[data-message-menu] [data-menu-reply]")),
    menuPin: Boolean(document.querySelector("[data-message-menu] [data-menu-pin]")),
    cancel: Boolean(document.querySelector("[data-message-menu] [data-menu-cancel-queued]")),
    unmount: () => act(async () => { menuRoot.unmount(); root.unmount(); }),
  };
}

describe("Copy on his own line before it is stored", () => {
  it("copies a line sent mid-turn from hover and the phone menu", async () => {
    const shown = await bubble(false);
    expect(shown).toMatchObject({ hoverCopy: true, menuCopy: true, hoverReply: false, menuReply: false, menuPin: false });
    await shown.unmount();
  });

  it("copies a held line from hover and its Send now / Cancel menu", async () => {
    const shown = await bubble(true);
    expect(shown).toMatchObject({ hoverCopy: true, menuCopy: true, cancel: true, hoverReply: false, menuReply: false, menuPin: false });
    await shown.unmount();
  });
});
