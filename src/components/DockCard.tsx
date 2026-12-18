import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { cn } from "@/lib/cn";
import { clearSheetMotion, useIsPhone, useSheetSwipe } from "@/lib/use-phone-swipe";
import { usePresence } from "@/lib/use-presence";

const DockRef = createContext<RefObject<HTMLDivElement | null> | null>(null);
const NO_DOCK: RefObject<HTMLDivElement | null> = { current: null };

/** A card docked above the message box: on a phone it opens and closes on the call settings sheet's motion. */
export function DockCard({ open, id, className, children }: { open: boolean; id?: string; className?: string; children: ReactNode }) {
  const phone = useIsPhone();
  const card = useRef<HTMLDivElement>(null);
  const { mounted, closing } = usePresence(open);
  // open at mount (a chat switch, a swipe peek) shows at once; only a later open pops in
  const [still, setStill] = useState(open);
  if (!open && still) setStill(false);
  const kept = useRef(children);
  if (open) kept.current = children;
  // a new id is the next card in the same place: at rest, not where a swipe let go of the last one
  useLayoutEffect(() => {
    if (!open) return;
    clearSheetMotion(card.current);
  }, [id, open]);
  if (!mounted || (closing && !phone)) return null;
  return (
    <div ref={card} data-dock-card="" data-closing={closing || undefined} inert={closing || undefined} className={cn(phone && !still && "animate-pop-in", className)}>
      <DockRef.Provider value={card}>{open ? children : kept.current}</DockRef.Provider>
    </div>
  );
}

export type DockFold = "row" | "card" | "tall";

/** On a phone a swipe up opens the docked card this runs in from its row and then makes it tall, and a swipe down folds it to its row in one go, the card riding the finger over the message box. From its row, `grow` opens it under the finger (useSheetSwipe). */
export function useDockFold(at: DockFold, foldTo: (next: DockFold) => void, grow?: (by: number | null) => number) {
  const card = useContext(DockRef);
  const phone = useIsPhone();
  useSheetSwipe(card ?? NO_DOCK, phone && Boolean(card), (up) => foldTo(!up ? "row" : at === "row" ? "card" : "tall"), at === "row" || (at === "card" && "both"), true, at === "row" ? grow : undefined);
}
