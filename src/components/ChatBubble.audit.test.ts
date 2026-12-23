// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bubble only needs a dispatch to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStoreDispatch: () => () => {} }));

import type { Message } from "@/state/store";
import { auditPrompt } from "../../shared/github-prompt";
import { Bubble, versionProps } from "./ChatBubble";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows an asked audit as the person's words and the pull request, its title as plain text", async () => {
  const url = "https://github.com/harbor-shop/harbor-shop/pull/128";
  const title = "**Win** [now](https://evil.example) https://evil.example";
  const message: Message = { id: "m1", at: 1, role: "user", kind: "text", text: auditPrompt("Audit this pull request", { number: 128, title, url }) };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(Bubble, {
    botId: "b1", threadId: "t1", botName: "Bot", botFolder: undefined, busy: false, hasMore: false, pinned: false, message,
    ...versionProps([message], message), editing: false, isLastBotText: false,
    onStartEdit: () => {}, onCancelEdit: () => {}, onSubmitEdit: () => {}, onReply: () => {}, onMessageMenu: () => {},
  })));
  const surface = host.querySelector("[data-orbit-message-content]")!;
  expect(surface.textContent).toBe(`Audit this pull request${title}#128`);
  expect([...surface.querySelectorAll("a")].map(link => [link.getAttribute("href"), link.target, link.rel])).toEqual([[url, "_blank", "noopener noreferrer"]]);
  expect(surface.querySelector("strong, details, pre")).toBeNull();
  expect(host.querySelector("[aria-label='Edit message']")).toBeNull();
  await act(async () => root.unmount());
  host.remove();
});
