import { setTestViewport } from "@/components/ProfileFields.test-dom.ts";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { usePhoneSwipe, type PhoneSwipePeek } from "./use-phone-swipe";

function Group({ row }: { row: boolean }) {
  const [id, select] = useState("stream");
  const [peek, show] = useState<PhoneSwipePeek | null>(null);
  const stage = usePhoneSwipe(id, true, select, undefined, () => ["stream", "history"], show);
  return createElement("main", { ref: stage }, row && createElement("p", null, "Earlier line"),
    peek && createElement("aside", { inert: true }, peek.id));
}

it.each(["touchend", "touchcancel"])("releases the chat on %s when a new line unmounts the touched row", async (end) => {
  setTestViewport(384, 832);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(Group, { row: true })));
    const row = host.querySelector("p")!;
    const stage = host.querySelector("main")!;
    const touch = (type: string, x?: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: x === undefined ? [] : [{ clientX: x, clientY: 170 }] });
      act(() => { row.dispatchEvent(event); });
    };
    touch("touchstart", 345);
    touch("touchmove", 27);
    expect(host.querySelector("aside")?.textContent).toBe("history");
    act(() => root.render(createElement(Group, { row: false })));
    expect(row.isConnected).toBe(false);
    touch(end);
    await act(async () => { await Promise.all(stage.getAnimations?.().map((a) => a.finished) ?? []); });
    expect([stage.style.transform, host.querySelector("aside")?.textContent]).toEqual(["", undefined]);
  } finally {
    act(() => root.unmount());
    host.remove();
    setTestViewport(1024, 800);
  }
});
