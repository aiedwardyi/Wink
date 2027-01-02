import { useRef, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { useSlideAway } from "@/lib/use-slide-away";

const UPDATE_CARD = "corner-card animate-pop-in fixed bottom-4 left-4 z-50 w-[300px] rounded-xl border border-hairline/40 bg-panel p-3.5 shadow-2xl shadow-black/50";

/** The spot, frame and motion of every lower left card. `close` is what its X does, and sliding the card away does the same; undefined when it shows no X. `about` names what the card says, so a slide never puts away what came in its place. */
export function UpdateCard({ about, close, children, ...data }: { about: string; close: (() => void) | undefined; children: ReactNode } & { [data: `data-${string}`]: string }) {
  const card = useRef<HTMLDivElement>(null);
  useSlideAway(card, close, about);
  return <div ref={card} data-no-swipe="" {...data} className={cn(UPDATE_CARD, close && "touch-pan-y")}>{children}</div>;
}
