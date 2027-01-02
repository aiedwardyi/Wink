import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** The scroll box under a row of tabs. Each tab gets a box of its own, so it opens at the top; a link's scroll to a row runs after that. */
export function TabScroll({ tab, className, children }: { tab: string; className?: string; children: ReactNode }) {
  return <div key={tab} className={cn("min-h-0 flex-1 overflow-y-auto", className)}>{children}</div>;
}
