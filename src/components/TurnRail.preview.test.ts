// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { TurnRail } from "./TurnRail";

const network = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => network);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows the visible prompts on first approach while the full turn index is pending", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(992);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  const zone = document.body.appendChild(document.createElement("div"));
  const scroller = document.body.appendChild(document.createElement("div"));
  const root = createRoot(zone);
  const messages: Message[] = Array.from({ length: 40 }, (_, i) => ({
    id: "leaf" + i, at: 1_800_000_000_000 + i * 60_000, text: "Leaf " + i, role: "user", kind: "text",
  }));
  let finish!: (wire: unknown) => void;
  network.api.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  try {
    await act(async () => root.render(createElement(TurnRail, {
      messages, threadId: "fern", scrollRef: { current: scroller }, enabled: true, following: true,
      latestShown: false, onJump: vi.fn(), onLatest: vi.fn(), onWheel: vi.fn(),
    })));
    const strip = zone.querySelector("[data-turn-rail-strip]")!;
    const approach = (clientX: number) => zone.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", clientX, clientY: 400 }));
    await vi.waitFor(() => {
      approach(961);
      expect(network.api).toHaveBeenCalledWith("/api/threads/fern/turns");
    });
    approach(980);
    expect.soft(strip.getAttribute("aria-valuemax"), "visible turns before response").toBe("40");
    finish({
      ids: messages.map(m => m.id), words: messages.map(m => m.text),
      at: messages.map((_, i) => i ? 60 : 1_800_000_000), media: messages.map(() => 0), first: messages[0]!.id,
    });
    await vi.waitFor(() => expect(strip.getAttribute("aria-valuemax")).toBe("40"));
    expect(network.api).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    zone.remove();
    scroller.remove();
  }
});
