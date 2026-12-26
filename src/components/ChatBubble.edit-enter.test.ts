// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bubble only needs a dispatch to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStoreDispatch: () => () => {} }));

import type { Message } from "@/state/store";
import { startEdit } from "@/lib/drafts";
import { Bubble, versionProps } from "./ChatBubble";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const message: Message = { id: "u1", at: 1, role: "user", kind: "text", text: "two words" };

async function edit(coarse: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query === "(pointer: coarse)", addEventListener: () => {}, removeEventListener: () => {} }));
  const onSubmitEdit = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(Bubble, {
    botId: "b1", threadId: "t1", botName: "Bot", botFolder: undefined, hasMore: false, pinned: false, message,
    ...versionProps([message], message), editing: startEdit("t1", message), isLastBotText: false,
    onStartEdit: () => {}, onCancelEdit: () => {}, onSubmitEdit, onReply: () => {}, onMessageMenu: () => {},
  })));
  const box = host.querySelector("textarea")!;
  const enter = (init: KeyboardEventInit) => act(async () => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
  });
  const send = () => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Send")!.click());
  return { onSubmitEdit, enter, send, unmount: () => act(async () => root.unmount()) };
}

describe("bubble editor Enter", () => {
  it("sends on a desktop Enter but not on an IME confirm", async () => {
    const editor = await edit(false);
    await editor.enter({ keyCode: 229 });
    expect(editor.onSubmitEdit).not.toHaveBeenCalled();
    await editor.enter({ keyCode: 13 });
    expect(editor.onSubmitEdit).toHaveBeenCalledWith("u1", "two words");
    await editor.unmount();
  });

  it("keeps Enter a newline on a phone, like the message box, and Send still sends", async () => {
    const editor = await edit(true);
    await editor.enter({ keyCode: 13 });
    expect(editor.onSubmitEdit).not.toHaveBeenCalled();
    await editor.send();
    expect(editor.onSubmitEdit).toHaveBeenCalledWith("u1", "two words");
    await editor.unmount();
  });
});
