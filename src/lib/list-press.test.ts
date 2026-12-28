// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchChatInput } from "./chat-switch-diag";
import { cancelListPress, watchListPress } from "./list-press";
import { useBackLayer } from "./use-back-layer";

const a = document.createElement("button");
const b = document.createElement("button");
const pick = vi.fn();
let stop: () => void;

beforeEach(() => {
  a.dataset.listPress = "a";
  b.dataset.listPress = "b";
  document.body.append(a, b);
  a.onclick = b.onclick = pick;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "elementFromPoint").mockReturnValue(a);
  stop = watchListPress();
});

afterEach(() => {
  stop();
  a.remove();
  b.remove();
  vi.restoreAllMocks();
  pick.mockClear();
});

const pointer = (type: string, row = a, pointerId = 1) => row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId }));
const click = (row = a) => row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));

it.each([["mouse", 0], ["touch", 1]] as const)("shares the %s release target with diagnostics", (pointerType, reads) => {
  const stopInput = watchChatInput();
  try {
    for (const event of ["pointerdown", "pointerup"]) {
      a.dispatchEvent(new PointerEvent(event, { pointerType, pointerId: 1, bubbles: true }));
    }
    click();
    expect(pick).toHaveBeenCalledOnce();
    expect(document.elementFromPoint).toHaveBeenCalledTimes(reads);
  } finally {
    stopInput();
  }
});

it("checks the physical release when a tab captured the mouse", () => {
  vi.spyOn(a, "hasPointerCapture").mockReturnValue(true);
  vi.mocked(document.elementFromPoint).mockReturnValue(b);
  for (const event of ["pointerdown", "pointerup"]) {
    a.dispatchEvent(new PointerEvent(event, { pointerType: "mouse", pointerId: 1, bubbles: true }));
  }
  click();
  expect(pick).not.toHaveBeenCalled();
});

it("accepts one complete press, and keyboard activation without a pointer", () => {
  pointer("pointerdown");
  pointer("pointerup");
  click();
  click();
  expect(pick).toHaveBeenCalledTimes(1);
  b.click();
  expect(pick).toHaveBeenCalledTimes(2);
});

it.each(["reused row", "moved", "clicked elsewhere", "cancelled", "menu", "blur", "two fingers", "unfocused", "dragged"])("ignores a press on a %s", (why) => {
  if (why === "unfocused") vi.mocked(document.hasFocus).mockReturnValue(false);
  pointer("pointerdown");
  if (why === "reused row") a.dataset.listPress = "c";
  if (why === "moved") vi.mocked(document.elementFromPoint).mockReturnValue(b);
  if (why === "cancelled") pointer("pointercancel");
  if (why === "menu") cancelListPress();
  if (why === "blur") window.dispatchEvent(new Event("blur"));
  if (why === "dragged") a.dispatchEvent(new Event("dragstart", { bubbles: true }));
  pointer("pointerup", a, why === "two fingers" ? 2 : 1);
  click(why === "clicked elsewhere" ? b : a);
  expect(pick).not.toHaveBeenCalled();
});

it("rejects a row that moved under a still pointer before the press", () => {
  pointer("pointermove", b);
  pointer("pointermove");
  pointer("pointerdown");
  pointer("pointerup");
  click();
  expect(pick).not.toHaveBeenCalled();
});

it.each([false, true])("uses an outside press only to dismiss a popup (desktop bridge %s)", async (bridge) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (bridge) vi.stubGlobal("ogb", {});
  const root = createRoot(document.createElement("div"));
  function Popup() {
    useBackLayer(true, () => {});
    return null;
  }
  try {
    await act(async () => root.render(createElement(Popup)));
    pointer("pointerdown");
    await act(async () => root.render(null));
    pointer("pointerup");
    click();
    expect(pick).not.toHaveBeenCalled();
    pointer("pointerdown");
    pointer("pointerup");
    click();
    expect(pick).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
