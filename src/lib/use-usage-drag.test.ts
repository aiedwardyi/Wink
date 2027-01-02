// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const save = vi.hoisted(() => vi.fn());
vi.mock("./usage-order", () => ({ saveUsageOrder: save, retryUsageOrder: vi.fn(), useUsageOrders: () => ({}), useUsageOrderFailed: () => null }));

import { reorderable, useUsageDrag } from "./use-usage-drag";

afterEach(() => {
  save.mockClear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("puts a dragged account back on Escape and leaves what holds the list open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pressed = vi.fn();
  function List() {
    const drag = useUsageDrag([{ base: "claude", accounts: [{ id: "a" }, { id: "b" }] }]);
    return createElement("div", { ref: drag.ref, onPointerDown: drag.onPointerDown },
      createElement("section", { "data-usage-engine": "", "data-usage-base": "claude" },
        ["a", "b"].map((id) => createElement("div", { key: id, "data-account-row": id, onClick: pressed, ...reorderable(id) }, id))));
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(List)));
  const row = host.querySelector<HTMLElement>('[data-account-row="a"]')!;
  const pointer = (type: string, clientY: number, buttons = 1) => act(async () => {
    row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", pointerId: 1, button: 0, buttons, clientY }));
  });
  const escape = async () => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => row.dispatchEvent(event));
    return event.defaultPrevented;
  };
  try {
    await pointer("pointerdown", 10);
    expect(await escape()).toBe(false);
    await pointer("pointermove", 60);
    expect(row.hasAttribute("data-usage-lifted")).toBe(true);
    expect(await escape()).toBe(true);
    expect(row.hasAttribute("data-usage-lifted")).toBe(false);
    await pointer("pointermove", 90);
    await pointer("pointerup", 90, 0);
    await act(async () => row.click());
    expect(row.hasAttribute("data-usage-lifted")).toBe(false);
    expect(pressed).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await new Promise((done) => setTimeout(done));
    await act(async () => row.click());
    expect(pressed).toHaveBeenCalledOnce();
    expect(await escape()).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
