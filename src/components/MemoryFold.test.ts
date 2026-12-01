// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryFold } from "./MemoryGroups";

describe("MemoryFold header", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const render = async (open: boolean) => {
    await act(async () => root.render(createElement(MemoryFold, { title: "Memory File", hint: "Loads at the start of every chat.", status: createElement("span", null, "Saved"), open, onToggle: () => {} })));
    const button = host.querySelector("button")!;
    return { button, header: button.parentElement! };
  };

  it("paints the hover fill on the whole header, not the button beside the status", async () => {
    const { button, header } = await render(false);
    expect(button.className).not.toMatch(/(^|\s)(hover:)?bg-/);
    expect(header.className).toContain("hover:bg-control");
  });

  it("shows no hover fill while open, so a tap leaves the band the card's color", async () => {
    const { button, header } = await render(true);
    expect(button.className).not.toMatch(/(^|\s)(hover:)?bg-/);
    expect(header.className).not.toContain("hover:bg-control");
    expect(header.className).toContain("bg-card");
  });
});
