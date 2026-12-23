import type { ReactNode } from "react";
import { AlertTriangle, Info } from "lucide-react";
import { CARD_BUTTON } from "@/lib/button-style";

export const GUIDE_BUTTON = `${CARD_BUTTON} flex items-center gap-1.5 border border-danger/30 px-2.5 py-1 text-[12.5px] text-ink hover:bg-danger/10 disabled:pointer-events-none disabled:opacity-50`;

/** notice: a calm note, not a failed reply: info mark instead of the warning sign. */
export function ChatGuide({ text, notice, children }: { text: ReactNode; notice?: boolean; children?: ReactNode }) {
  return (
    <div className="flex justify-start">
      <div className="w-fit max-w-[min(42rem,78%)] rounded-xl border border-hairline/50 bg-inset px-3.5 py-2.5 text-[13.5px] text-ink">
        <div className="flex items-start gap-2">
          {notice ? <Info size={15} className="mt-0.5 shrink-0 text-warning" /> : <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" />}
          <span className="min-w-0 break-words">{text}</span>
        </div>
        {children}
      </div>
    </div>
  );
}
