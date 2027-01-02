import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function MessageSurface({ user, children }: { user: boolean; children: ReactNode }) {
  return (
    <div
      data-orbit-message-content
      className={cn(
        "w-fit max-w-full rounded-2xl text-[15px] leading-relaxed break-words",
        user ? "bg-bubble-user px-4 py-2.5 whitespace-pre-wrap text-ink" : "bg-card px-4 py-2.5 text-ink",
      )}
    >
      {children}
    </div>
  );
}
