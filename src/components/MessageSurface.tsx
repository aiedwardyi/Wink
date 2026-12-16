import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function MessageSurface({ user, webhook, children }: { user: boolean; webhook?: boolean; children: ReactNode }) {
  return (
    <div
      data-orbit-message-content
      className={cn(
        "w-fit max-w-full rounded-2xl text-[15px] leading-relaxed break-words",
        user && webhook
          ? "overflow-hidden border border-accent/25 bg-card text-ink shadow-[0_10px_30px_rgba(0,0,0,0.18)]"
          : user
            ? "bg-bubble-user px-4 py-2.5 whitespace-pre-wrap text-ink"
            : "bg-card px-4 py-2.5 text-ink",
      )}
    >
      {children}
    </div>
  );
}
