import { useLayoutEffect, useRef } from "react";

/** The pane (Show, Check, Media), Bot Details, the Inspector and the desktop terminal share one right slot. */
export type SlotPanel = "show" | "details" | "inspector" | "terminal";

/** Every open panel but the one that just opened. */
export function slotEvictions(was: readonly SlotPanel[], now: readonly SlotPanel[]): SlotPanel[] {
  const fresh = now.find((panel) => !was.includes(panel));
  return fresh ? now.filter((panel) => panel !== fresh) : [];
}

// a layout effect, so both panels never paint side by side for a frame
/** `left` hears each panel that left the slot, closed or pushed out, with the slot as it is now. */
export function useRightSlot(open: readonly SlotPanel[], close: (panel: SlotPanel, by: SlotPanel) => void, left?: (panel: SlotPanel, now: readonly SlotPanel[]) => void) {
  const was = useRef(open);
  useLayoutEffect(() => {
    const fresh = open.find((panel) => !was.current.includes(panel));
    for (const panel of slotEvictions(was.current, open)) close(panel, fresh!);
    for (const panel of was.current) if (!open.includes(panel)) left?.(panel, open);
    was.current = open;
  });
}
