import { AlertTriangle, Check } from "lucide-react";

import { useStore } from "@/state/store";

export function AppErrorBanner() {
  const { state } = useStore();
  const text = state.error ?? state.notice?.text;
  if (!text) return null;
  return (
    <div className="w-full px-5">
      <div className="mb-2 flex items-start gap-2 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink">
        {state.error ? <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" /> : <Check size={15} className="mt-0.5 shrink-0 text-success" />}
        <span className="min-w-0 break-words">{text}</span>
      </div>
    </div>
  );
}
