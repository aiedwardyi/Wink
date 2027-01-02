// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FileDropOverlay } from "./FileDropOverlay";

it.each([["beside an open side pane", 320, 800, [360, 680]], ["alone in the window", 0, 1440, [40, 40]]] as const)("stands in the middle of a chat %s", async (_where, left, right, sides) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 1440);
  const chat = document.body.appendChild(document.createElement("main"));
  vi.spyOn(chat, "getBoundingClientRect").mockReturnValue(new DOMRect(left, 0, right - left, 900));
  const root = createRoot(chat);
  try {
    await act(async () => root.render(createElement(FileDropOverlay, { label: "Drop" })));
    const { paddingLeft, paddingRight } = (chat.firstElementChild as HTMLElement).style;
    expect([paddingLeft, paddingRight]).toEqual(sides.map((side) => `${side}px`));
  } finally {
    await act(async () => root.unmount());
    chat.remove();
    vi.unstubAllGlobals();
  }
});
