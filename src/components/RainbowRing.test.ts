// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RainbowRing } from "./RainbowRing";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("reuses border widths across chats and measures each frame on appearance changes", async () => {
  const html = document.documentElement;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const computed = vi.spyOn(globalThis, "getComputedStyle").mockImplementation((frame) => {
    const width = frame.hasAttribute("data-segmented-thumb") ? "1px" : html.dataset.shape === "boxy" ? "3px" : html.dataset.skin === "messenger" ? "1px" : "2px";
    return { borderTopWidth: width, borderRightWidth: width, borderBottomWidth: width, borderLeftWidth: width } as CSSStyleDeclaration;
  });
  const mount = (chat: string) => act(async () => {
    root.render(createElement("div", { key: chat },
      createElement("div", { "data-orbit-composer-frame": "" }, createElement(RainbowRing, { theme: false })),
      createElement("div", { "data-segmented-thumb": "" }, createElement(RainbowRing, { theme: true })),
    ));
  });
  const insets = () => [...host.querySelectorAll<HTMLElement>("[data-orbit-rainbow]")].map((ring) => ring.style.inset);
  try {
    html.dataset.skin = "precision-arcade";
    await mount("first");
    expect(insets()).toEqual(["-2px -2px -2px -2px", "-1px -1px -1px -1px"]);
    const reads = computed.mock.calls.length;
    expect(reads).toBe(2);
    await mount("second");
    expect(insets()).toEqual(["-2px -2px -2px -2px", "-1px -1px -1px -1px"]);
    expect(computed).toHaveBeenCalledTimes(reads);

    html.dataset.skin = "messenger";
    await vi.waitFor(() => expect(insets()[0]).toBe("-1px -1px -1px -1px"));
    html.dataset.shape = "boxy";
    await vi.waitFor(() => expect(insets()[0]).toBe("-3px -3px -3px -3px"));
  } finally {
    act(() => root.unmount());
    computed.mockRestore();
    host.remove();
    delete html.dataset.skin;
    delete html.dataset.shape;
  }
});
